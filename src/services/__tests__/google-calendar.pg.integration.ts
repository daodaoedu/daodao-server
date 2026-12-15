import { randomUUID } from 'node:crypto';
import express from 'express';
import cookieParser from 'cookie-parser';
import { getAuthCookieName } from '../../utils/cookie-config';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import router from '../../routes/google-calendar.routes';
import { globalErrorHandler } from '../../middleware/error.middleware';
import { prisma } from '../database/prisma.service';
import { startCalendarSync, syncCalendar } from '../google-calendar.service';
import * as google from '../google-calendar-client';
import * as sync from '../google-calendar-sync';

const suite = process.env.RUN_GOOGLE_CALENDAR_PG === '1' ? describe : describe.skip;
suite('Calendar HTTP and durable job lifecycle', () => {
  const app = express();
  app.use(cookieParser(), express.json(), router, globalErrorHandler);
  const email = 'member@example.org';
  const calendars = [{ id: email, name: '我的日曆', primary: true }, { id: 'other', name: '中文 ABC', primary: false }];
  let user = 0;
  const auth = (id = user) => ({ Authorization: 'Bearer ' + jwt.sign({ id }, process.env.JWT_SECRET || 'test') });
  const where = () => ({ user_id: user });
  const link = () => prisma.google_calendar_links.findUniqueOrThrow({ where: where() });

  beforeAll(async () => {
    const target = new URL(process.env.DATABASE_URL || '');
    if (target.host !== '127.0.0.1:56344' || !['/postgres', '/daodao_test'].includes(target.pathname)
      || process.env.RUN_GOOGLE_CALENDAR_PG !== '1') throw new Error('Requires disposable local PostgreSQL');
    Object.assign(process.env, {
      GOOGLE_CALENDAR_CLIENT_ID: 'test', GOOGLE_CALENDAR_CLIENT_SECRET: 'test',
      GOOGLE_CALENDAR_REDIRECT_URI: 'https://example.org/callback',
      GOOGLE_CALENDAR_ENCRYPTION_KEYS: JSON.stringify({ v1: Buffer.alloc(32, 7).toString('base64') }),
      GOOGLE_CALENDAR_ACTIVE_KEY_VERSION: 'v1', FRONTEND_URL: 'https://example.org'
    });
    const role = (await prisma.roles.findFirstOrThrow({ where: { name: 'User' } })).id;
    user = (await prisma.users.create({ data: { role_id: role, mongo_id: randomUUID(), tag_list: [] } })).id;
  });

  beforeEach(() => {
    jest.spyOn(google, 'exchangeCode').mockResolvedValue({ sub: 'subject', email, refreshToken: 'private-refresh', accessToken: 'access' });
    jest.spyOn(google, 'refreshAccessToken').mockResolvedValue('access');
    jest.spyOn(google, 'listCalendars').mockResolvedValue(calendars);
    jest.spyOn(sync, 'reconcileCalendar').mockResolvedValue();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    if (user) await request(app).delete('/').set(auth()).expect(200);
  });
  afterAll(async () => {
    if (user) await prisma.users.delete({ where: { id: user } });
    await prisma.$disconnect();
  });

  async function start() {
    const res = await request(app).post('/connect').set(auth()).send({ consent: true }).expect(200);
    return new URL(res.body.data.url).searchParams.get('state');
  }
  async function connect() {
    const state = await start();
    await request(app).get('/callback').set(auth()).query({ state, code: 'code' }).expect(302)
      .expect('Location', 'https://example.org/settings/calendar?calendar=success');
    return state;
  }

  test('requires consent, binds state to login, consumes denial and rejects replay', async () => {
    await request(app).get('/').expect(401);
    await request(app).post('/connect').set(auth()).send({ consent: false }).expect(400);
    const state = await start();
    await request(app).get('/callback').set(auth(user + 1)).query({ state, code: 'code' }).expect('Location', /calendar=error/);
    await request(app).get('/callback').set(auth()).query({ state, error: 'access_denied' }).expect('Location', /calendar=error/);
    await request(app).get('/callback').set(auth()).query({ state, code: 'code' }).expect('Location', /calendar=error/);
    expect(google.exchangeCode).not.toHaveBeenCalled();
    expect((await request(app).get('/').set(auth())).body.data.linked).toBe(false);
    const used = await connect();
    await request(app).get('/callback').set(auth()).query({ state: used, code: 'code' }).expect('Location', /calendar=error/);
    expect(google.exchangeCode).toHaveBeenCalledTimes(1);
    expect((await link()).refresh_cipher).not.toContain('private-refresh');
    const response = await request(app).get('/').set(auth()).expect(200);
    expect(response.body.data).toEqual({ linked: true, enabled: true, email, calendarId: email, calendars, status: 'pending' });
  });

  test('expired attempts and failed grants never create a job', async () => {
    const state = await start();
    await prisma.google_calendar_oauth.update({ where: where(), data: { expires_at: new Date(0) } });
    await request(app).get('/callback').set(auth()).query({ state, code: 'code' }).expect('Location', /calendar=error/);
    expect(google.exchangeCode).not.toHaveBeenCalled();
    jest.mocked(google.exchangeCode).mockRejectedValueOnce(new google.GoogleCalendarError(403, true));
    await request(app).get('/callback').set(auth()).query({ state: await start(), code: 'code' }).expect('Location', /calendar=error/);
    expect(await prisma.google_calendar_links.findUnique({ where: where() })).toBeNull();
  });

  test('calendar outage preserves link and keeps previous destination until a validated change', async () => {
    await connect();
    jest.mocked(google.listCalendars).mockRejectedValue(new google.GoogleCalendarError(503));
    const settings = await request(app).get('/').set(auth()).expect(200);
    expect(settings.body.data).toMatchObject({ linked: true, status: 'failed', calendars: [] });
    await request(app).patch('/').set(auth()).send({ calendarId: 'other' }).expect(503);
    expect((await link()).calendar_id).toBe(email);
  });

  test('pause and unlink suppress queued work, resume targets only the selected owner calendar', async () => {
    await connect();
    await request(app).patch('/').set(auth()).send({ calendarId: 'shared' }).expect(400);
    await request(app).patch('/').set(auth()).send({ enabled: false }).expect(200);
    await request(app).patch('/').set(auth()).send({ calendarId: 'other' }).expect(200);
    await syncCalendar(user);
    expect(sync.reconcileCalendar).not.toHaveBeenCalled();
    await request(app).patch('/').set(auth()).send({ enabled: true }).expect(200);
    await Promise.all([syncCalendar(user), syncCalendar(user)]);
    expect(sync.reconcileCalendar).toHaveBeenCalledTimes(1);
    expect(sync.reconcileCalendar).toHaveBeenCalledWith(user, 'subject', 'other', 'access', email, expect.any(Number));
    await request(app).post('/retry').set(auth()).send({}).expect(200);
    await request(app).delete('/').set(auth()).expect(200);
    await syncCalendar(user);
    expect(sync.reconcileCalendar).toHaveBeenCalledTimes(1);
    expect(await prisma.google_calendar_links.findUnique({ where: where() })).toBeNull();
  });

  test('a new worker picks up the durable first sync and schedules the next comparison', async () => {
    await connect();
    const before = Date.now();
    const stop = startCalendarSync();
    try {
      let row = await link();
      for (let i = 0; i < 50 && row.status === 'pending'; i++) {
        await new Promise(resolve => setTimeout(resolve, 50));
        row = await link();
      }
      expect(row.status).toBe('idle');
      expect(row.next_run.getTime()).toBeGreaterThanOrEqual(before + 120_000);
      expect(sync.reconcileCalendar).toHaveBeenCalledTimes(1);
    } finally {
      stop?.();
    }
  });

  test('deactivation prevents already queued sync without removing events, reactivation resumes it', async () => {
    await connect();
    try {
      await prisma.users.update({ where: { id: user }, data: { is_active: false } });
      await syncCalendar(user);
      expect(google.refreshAccessToken).not.toHaveBeenCalled();
      expect(sync.reconcileCalendar).not.toHaveBeenCalled();
      expect((await link()).status).toBe('pending');
    } finally {
      await prisma.users.update({ where: { id: user }, data: { is_active: true } });
    }
    await syncCalendar(user);
    expect(sync.reconcileCalendar).toHaveBeenCalledTimes(1);
  });

  test('bounded retries, manual retry, invalid grant stops subsequent API calls', async () => {
    await connect();
    jest.mocked(sync.reconcileCalendar).mockRejectedValue(new Error('outage'));
    for (const delay of [15, 30, 60, 0]) {
      await prisma.google_calendar_links.update({ where: where(), data: { next_run: new Date(0) } });
      const before = Date.now();
      await syncCalendar(user);
      const row = await link();
      expect(row.status).toBe(delay ? 'pending' : 'failed');
      expect(row.next_run.getTime()).toBeGreaterThanOrEqual(before + delay * 1000);
    }
    await request(app).post('/retry').set(auth()).send({}).expect(200);
    jest.mocked(google.refreshAccessToken).mockClear().mockRejectedValue(new google.GoogleCalendarError(401, true));
    await syncCalendar(user);
    await syncCalendar(user);
    expect((await request(app).get('/').set(auth())).body.data.status).toBe('reauth');
    expect(google.refreshAccessToken).toHaveBeenCalledTimes(1);
  });

  test('cookie callback through Google HTTP transport, durable sync, paused move and disconnect', async () => {
    jest.restoreAllMocks();
    const transport = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('Unexpected external request'));
    const origin = 'https://www.googleapis.com/calendar/v3';
    const list = { items: [
      { id: 'mine', primary: true, accessRole: 'owner' },
      { id: 'other', dataOwner: email, accessRole: 'owner' }
    ] };
    const tokens = { access_token: 'short', refresh_token: 'long',
      scope: 'openid email https://www.googleapis.com/auth/calendar.events.owned https://www.googleapis.com/auth/calendar.calendarlist.readonly' };
    const grant = (): void => {
      transport.mockResolvedValueOnce(Response.json(tokens)).mockResolvedValueOnce(Response.json(list));
    };
    const copies = new Map<string, google.RemoteEvent>();
    const writes: string[] = [];
    const insert: typeof fetch = async (input, init) => {
      const body = JSON.parse(String(init?.body));
      writes.push(String(init?.method) + ' ' + new URL(String(input)).pathname);
      copies.set(body.id, { ...body, etag: 'verified' });
      return Response.json({ id: body.id });
    };
    const org = await prisma.organization.create({ data: { name: randomUUID() } });
    const program = await prisma.programs.create({ data: { organization_id: org.id, name: randomUUID() } });
    const cohort = await prisma.cohorts.create({ data: {
      program_id: program.id, display_name: '週末讀書會', slug: randomUUID(), status: 'published',
      start_date: new Date('2099-01-01'), end_date: new Date('2099-01-31'), interaction_modes: ['sync'],
      timezone: 'Asia/Taipei'
    } });
    try {
      await prisma.cohort_enrollments.create({ data: { cohort_id: cohort.id, user_id: user, status: 'joined' } });
      await prisma.cohort_sessions.create({ data: {
        cohort_id: cohort.id, session_date: new Date('2099-01-15'),
        start_time: new Date('1970-01-01T10:00:00Z'), end_time: new Date('1970-01-01T11:00:00Z')
      } });
      const state = await start();
      transport.mockResolvedValueOnce(Response.json(tokens))
        .mockResolvedValueOnce(Response.json({ email, sub: 'account', email_verified: true }))
        .mockResolvedValueOnce(Response.json(list));
      await request(app).get('/callback').set('Cookie', getAuthCookieName() + '=' + auth().Authorization.slice(7))
        .query({ state, code: 'test-code' }).expect('Location', /calendar=success/);
      grant();
      transport.mockImplementationOnce(insert);
      await syncCalendar(user);
      expect((await link()).status).toBe('idle');
      const first = await prisma.google_calendar_events.findFirstOrThrow({ where: where() });
      expect(copies.get(first.event_id)?.start?.dateTime).toBe('2099-01-15T02:00:00.000Z');
      await request(app).patch('/').set(auth()).send({ enabled: false }).expect(200);
      grant();
      await request(app).patch('/').set(auth()).send({ calendarId: 'other' }).expect(200);
      const paused = transport.mock.calls.length;
      await syncCalendar(user);
      expect(transport).toHaveBeenCalledTimes(paused);
      await request(app).patch('/').set(auth()).send({ enabled: true }).expect(200);
      grant();
      transport.mockImplementationOnce(insert).mockResolvedValueOnce(Response.json(copies.get(first.event_id)))
        .mockImplementationOnce(async (url, init) => {
          writes.push(String(init?.method) + ' ' + new URL(String(url)).pathname);
          return new Response(null, { status: 204 });
        });
      await syncCalendar(user);
      expect(writes).toEqual([
        'POST /calendar/v3/calendars/mine/events', 'POST /calendar/v3/calendars/other/events',
        'DELETE /calendar/v3/calendars/mine/events/' + first.event_id
      ]);
      expect(transport.mock.calls.filter(([url]) => String(url).startsWith(origin) && String(url).includes('/events'))).toHaveLength(4);
      expect(await prisma.google_calendar_events.findMany({ where: where() })).toEqual([
        expect.objectContaining({ calendar_id: 'other', confirmed: true })
      ]);
      const done = transport.mock.calls.length;
      await request(app).delete('/').set(auth()).expect(200);
      await syncCalendar(user);
      expect(transport).toHaveBeenCalledTimes(done);
    } finally {
      await prisma.google_calendar_events.deleteMany({ where: where() });
      await prisma.cohort_enrollments.deleteMany({ where: { cohort_id: cohort.id } });
      await prisma.cohort_sessions.deleteMany({ where: { cohort_id: cohort.id } });
      await prisma.cohorts.delete({ where: { id: cohort.id } });
      await prisma.programs.delete({ where: { id: program.id } });
      await prisma.organization.delete({ where: { id: org.id } });
    }
  }, 30000);
});
