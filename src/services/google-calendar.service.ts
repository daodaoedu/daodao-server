import { createHash, randomBytes } from 'node:crypto';
import type { Prisma, google_calendar_events as EventMapping, google_calendar_links as Link } from '../../generated/prisma';
import { BadRequestError, ConflictError, ServiceUnavailableError } from '../middleware/error.middleware';
import { prisma } from './database/prisma.service';
import {
  authorizationUrl, decryptToken, encryptToken, exchangeCode, GoogleCalendarError,
  listCalendars, refreshAccessToken, revokeToken
} from './google-calendar-client';
import { loggerService } from './logging/logger.service';
import { reconcileCalendar, removeUpcomingEvents } from './google-calendar-sync';

type Tx = Prisma.TransactionClient;
const hash = (state: string): string => createHash('sha256').update(state).digest('hex');
const queued = (): Pick<Link, 'status' | 'attempts' | 'next_run'> => ({ status: 'pending', attempts: 0, next_run: new Date() });

/** Lock the account across replicas, including when a link doesn't exist yet.
 * Mapping writes commit independently, so an interrupted move can resume. */
function serialized<T>(userId: number, run: (tx: Tx) => Promise<T>): Promise<T> {
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(634, ${userId}::int)`;
    return run(tx);
  }, { timeout: 240_000 });
}

/** Only the latest ten-minute attempt can complete, for the same signed-in user. */
export async function beginCalendar(userId: number): Promise<{ url: string }> {
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(48).toString('base64url');
  let url: string;
  try {
    url = authorizationUrl(state, verifier);
  } catch {
    throw new ServiceUnavailableError('目前無法連結 Google 日曆');
  }
  const data = { state_hash: hash(state), verifier, expires_at: new Date(Date.now() + 600_000) };
  await serialized(userId, async tx => {
    const link = await tx.google_calendar_links.findUnique({ where: { user_id: userId } });
    if (link && link.status !== 'reauth') throw new ConflictError('已連結 Google 帳戶');
    await tx.google_calendar_oauth.upsert({
      where: { user_id: userId }, create: { user_id: userId, ...data }, update: data
    });
  });
  return { url };
}

/** Consume state even on denial. Never trust a browser-supplied identity or target. */
export function finishCalendar(userId: number, state: string, code?: string): Promise<boolean> {
  return serialized(userId, async tx => {
    const where = { user_id: userId };
    const attempt = await tx.google_calendar_oauth.findUnique({ where });
    if (!attempt || attempt.state_hash !== hash(state)) return false;
    await tx.google_calendar_oauth.delete({ where });
    if (!code || attempt.expires_at.getTime() <= Date.now()) return false;
    const existing = await tx.google_calendar_links.findUnique({ where });
    try {
      const account = await exchangeCode(code, attempt.verifier);
      if (existing && existing.subject !== account.sub) return false;
      const calendars = await listCalendars(account.accessToken, account.email);
      const primary = calendars.find(c => c.primary);
      if (!primary) return false;
      const credentials = {
        subject: account.sub, email: account.email,
        refresh_cipher: encryptToken(`${userId}:${account.sub}`, account.refreshToken), ...queued()
      };
      await tx.google_calendar_links.upsert({
        where, create: { ...where, ...credentials, calendar_id: primary.id },
        update: { ...credentials, status: existing?.enabled ? 'pending' : 'idle' }
      });
      return true;
    } catch {
      return false;
    }
  });
}

/** Refresh tokens and access tokens stay inside the service. */
const access = (link: Link): Promise<string> => refreshAccessToken(decryptToken(`${link.user_id}:${link.subject}`, link.refresh_cipher));
const revoked = (err: unknown): boolean => err instanceof GoogleCalendarError && err.reauth;

/** Unlink and account deletion: remove Dao Dao copies that have not ended, then revoke the grant.
 * Failures are logged (user id, counts and HTTP status only) and never block local deletion:
 * an undecryptable or rejected token must not keep the user's data around. */
export async function retireCalendarGrant(
  link: Pick<Link, 'user_id' | 'subject' | 'refresh_cipher'>, events: EventMapping[]
): Promise<void> {
  const userId = link.user_id;
  let token: string;
  try {
    token = decryptToken(`${userId}:${link.subject}`, link.refresh_cipher);
  } catch {
    loggerService.warn('Google Calendar token decrypt failed, skipping event cleanup and revoke', { userId });
    return;
  }
  if (events.length > 0) {
    try {
      const { statuses, ...counts } = await removeUpcomingEvents(await refreshAccessToken(token), events);
      const log = counts.failed > 0 ? loggerService.warn : loggerService.info;
      log.call(loggerService, 'Google Calendar upcoming events cleanup', { userId, ...counts, statuses });
    } catch (err) {
      const status = err instanceof GoogleCalendarError ? err.status : 502;
      loggerService.warn('Google Calendar access token refresh failed, skipping event cleanup', { userId, status });
    }
  }
  const result = await revokeToken(token);
  if (!result.ok) loggerService.warn('Google Calendar token revoke failed', { userId, status: result.status });
}

/** A failed list request never implies that the configured destination is writable. */
export function readCalendar(userId: number) {
  return serialized(userId, async tx => {
    const where = { user_id: userId };
    const link = await tx.google_calendar_links.findUnique({ where });
    if (!link) return { linked: false, email: null, enabled: false, calendarId: null, calendars: [], status: 'idle' };
    const result = { linked: true, email: link.email, enabled: link.enabled, calendarId: link.calendar_id };
    let status = link.status;
    if (status !== 'reauth') {
      try {
        const calendars = await listCalendars(await access(link), link.email);
        if (!calendars.some(c => c.id === link.calendar_id)) status = 'failed';
        return { ...result, status, calendars };
      } catch (err) {
        status = revoked(err) ? 'reauth' : 'failed';
        if (status === 'reauth') await tx.google_calendar_links.update({ where, data: { status } });
      }
    }
    return { ...result, status, calendars: [] };
  });
}

/** Serialize explicit settings changes with dispatch and OAuth callbacks. */
export async function changeCalendar(userId: number, change: { enabled: boolean } | { calendarId: string } | 'retry' | 'unlink'): Promise<void> {
  const success = await serialized(userId, async tx => {
    const where = { user_id: userId };
    if (change === 'unlink') {
      // Upcoming Dao Dao copies are removed so a relink cannot duplicate them; ended ones stay.
      const current = await tx.google_calendar_links.findUnique({ where });
      if (current) await retireCalendarGrant(current, await tx.google_calendar_events.findMany({ where }));
      await tx.google_calendar_oauth.deleteMany({ where });
      await tx.google_calendar_links.deleteMany({ where });
      await tx.google_calendar_events.deleteMany({ where });
      return true;
    }
    const link = await tx.google_calendar_links.findUnique({ where });
    if (!link || link.status === 'reauth') throw new ConflictError('請重新連結 Google 帳戶');
    const enabled = change !== 'retry' && 'enabled' in change ? change.enabled : link.enabled;
    let calendarId = link.calendar_id;
    if (change !== 'retry' && 'calendarId' in change) {
      let calendars;
      try {
        calendars = await listCalendars(await access(link), link.email);
      } catch (err) {
        if (revoked(err)) await tx.google_calendar_links.update({ where, data: { status: 'reauth' } });
        return false;
      }
      if (!calendars.some(c => c.id === change.calendarId)) throw new BadRequestError('無法寫入此日曆');
      calendarId = change.calendarId;
    }
    await tx.google_calendar_links.update({
      where, data: { ...queued(), enabled, calendar_id: calendarId, status: enabled ? 'pending' : 'idle' }
    });
    return true;
  });
  if (!success) throw new ServiceUnavailableError('同步失敗，請重試');
}

// Match session validity: legacy NULL is active. Skip suspended members without
// treating suspension as an exit that would remove existing Google events.
const activeMember = { users: { OR: [{ is_active: true }, { is_active: null }] } };
const delays = [15, 30, 60];

/** Re-read under lock so a queued job cannot outlive pause or disconnect. */
export function syncCalendar(userId: number): Promise<void> {
  const deadline = Date.now() + 180_000;
  return serialized(userId, async tx => {
    const where = { user_id: userId };
    const link = await tx.google_calendar_links.findFirst({ where: { ...where, ...activeMember } });
    if (!link?.enabled || !['idle', 'pending'].includes(link.status) || link.next_run.getTime() > Date.now()) return;
    try {
      await reconcileCalendar(userId, link.subject, link.calendar_id, await access(link), link.email, deadline);
    } catch (err) {
      const delay = delays[link.attempts];
      await tx.google_calendar_links.update({ where, data: {
        attempts: link.attempts + 1, status: revoked(err) ? 'reauth' : delay ? 'pending' : 'failed',
        next_run: new Date(Date.now() + (delay ?? 0) * 1000)
      } });
      return;
    }
    await tx.google_calendar_links.update({ where, data: {
      status: 'idle', attempts: 0, next_run: new Date(Date.now() + 120_000)
    } });
  });
}

/** Durable due times survive restarts. Bound parallelism and skip disabled deployments. */
export function startCalendarSync(): (() => void) | undefined {
  if (!process.env.GOOGLE_CALENDAR_CLIENT_ID) return;
  let stopped = false;
  let timer: NodeJS.Timeout;
  const poll = async (): Promise<void> => {
    let delay = 5000;
    try {
      const due = await prisma.google_calendar_links.findMany({
        where: { ...activeMember, enabled: true, status: { in: ['idle', 'pending'] }, next_run: { lte: new Date() } },
        orderBy: { next_run: 'asc' }, select: { user_id: true }, take: 3
      });
      const results = await Promise.allSettled(due.map(row => syncCalendar(row.user_id)));
      if (results.some(r => r.status === 'rejected')) console.error('Google Calendar dispatch failed');
      else if (due.length === 3) delay = 100;
    } catch {
      console.error('Google Calendar queue unavailable');
    }
    if (!stopped) timer = setTimeout(poll, delay);
  };
  void poll();
  return (): void => { stopped = true; clearTimeout(timer); };
}
