import { createHash } from 'node:crypto';
import { z } from 'zod';
import { loadEnvelopeEncryptionConfig, type EnvelopeEncryptionConfig } from '../config/envelope-encryption.config';
import { decryptEnvelope, encryptEnvelope } from './envelope-encryption.service';

const CALENDAR = 'https://www.googleapis.com/calendar/v3';
const TOKEN = 'https://oauth2.googleapis.com/token';
const REVOKE = 'https://oauth2.googleapis.com/revoke';
const SCOPES = [
  'openid', 'email',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'https://www.googleapis.com/auth/calendar.events.owned'
];

/** Never expose a Google response, network exception, bearer token or OAuth code in errors. */
export class GoogleCalendarError extends Error {
  constructor(public readonly status: number, public readonly reauth = false) {
    super('Google Calendar request failed');
    this.name = 'GoogleCalendarError';
  }
}

/** A standalone versioned keyring allows rotation independently of sign-in credentials. */
function keyring(): EnvelopeEncryptionConfig {
  return loadEnvelopeEncryptionConfig({
    label: 'Google Calendar',
    keysEnv: 'GOOGLE_CALENDAR_ENCRYPTION_KEYS',
    activeVersionEnv: 'GOOGLE_CALENDAR_ACTIVE_KEY_VERSION'
  });
}

/** Bind refresh tokens to their local owner with AES-256-GCM associated data. */
export function encryptToken(userId: number | string, token: string): string {
  const { version, iv, authTag, ciphertext } = encryptEnvelope(token, `google-calendar:${userId}`, keyring());
  return JSON.stringify([version, Buffer.concat([iv, authTag, ciphertext]).toString('base64')]);
}

/** The authenticated payload has a fixed 12-byte IV and 16-byte authentication tag. */
export function decryptToken(userId: number | string, encrypted: string): string {
  try {
    const [version, encoded] = z.tuple([z.string(), z.string()]).parse(JSON.parse(encrypted));
    const data = Buffer.from(encoded, 'base64');
    if (data.length <= 28 || data.toString('base64') !== encoded) throw new GoogleCalendarError(500);
    return decryptEnvelope({
      version, iv: data.subarray(0, 12), authTag: data.subarray(12, 28), ciphertext: data.subarray(28)
    }, `google-calendar:${userId}`, keyring());
  } catch {
    throw new GoogleCalendarError(500);
  }
}

/** Keep the calendar client distinct from the platform's ordinary Google sign-in. */
function credentials(): { client_id: string; client_secret: string; redirect_uri: string } {
  const {
    GOOGLE_CALENDAR_CLIENT_ID: client_id,
    GOOGLE_CALENDAR_CLIENT_SECRET: client_secret,
    GOOGLE_CALENDAR_REDIRECT_URI: redirect_uri
  } = process.env;
  if (!client_id || !client_secret || !redirect_uri) throw new GoogleCalendarError(503);
  return { client_id, client_secret, redirect_uri };
}

/** Request offline access with a one-time state and S256 proof key. */
export function authorizationUrl(state: string, verifier: string): string {
  const { client_id, redirect_uri } = credentials();
  keyring();
  const params = new URLSearchParams({
    client_id, redirect_uri, response_type: 'code', scope: SCOPES.join(' '),
    access_type: 'offline', prompt: 'select_account consent', state,
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url')
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

/** Google errors may contain private data. Keep just retry and reauthorization signals. */
async function request(url: string, options: RequestInit): Promise<unknown> {
  try {
    const res = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(10_000) });
    if (!res.ok) {
      const payload: unknown = await res.json().catch(() => null);
      const error = z.object({ error: z.string() }).safeParse(payload);
      const revoked = error.success && ['invalid_grant', 'invalid_token', 'invalid_scope'].includes(error.data.error);
      const insufficient = res.headers.get('www-authenticate')?.includes('insufficient_scope');
      throw new GoogleCalendarError(res.status, res.status === 401 || revoked || insufficient);
    }
    return res.status === 204 ? null : await res.json();
  } catch (error) {
    if (error instanceof GoogleCalendarError) throw error;
    throw new GoogleCalendarError(502);
  }
}

/** Don't surface schema errors containing token or calendar data. */
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new GoogleCalendarError(502);
  return result.data;
}

const tokenSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  scope: z.string().optional()
});

/** Validate granular consent. A refresh response may omit unchanged scopes. */
async function grant(fields: Record<string, string>): Promise<z.infer<typeof tokenSchema>> {
  const { client_id, client_secret } = credentials();
  const tokens = parse(tokenSchema, await request(TOKEN, {
    method: 'POST', body: new URLSearchParams({ client_id, client_secret, ...fields })
  }));
  if (tokens.scope !== undefined || fields.grant_type === 'authorization_code') {
    const granted = new Set(tokens.scope?.split(/\s+/));
    if (granted.has('https://www.googleapis.com/auth/userinfo.email')) granted.add('email');
    if (!SCOPES.every(scope => granted.has(scope))) throw new GoogleCalendarError(403, true);
  }
  return tokens;
}

/** Resolve identity directly from Google's UserInfo endpoint with the exchanged bearer. */
export async function exchangeCode(code: string, verifier: string): Promise<{
  sub: string; email: string; refreshToken: string; accessToken: string;
}> {
  const { access_token, refresh_token } = await grant({
    grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: credentials().redirect_uri
  });
  if (!refresh_token) throw new GoogleCalendarError(403, true);
  const { sub, email } = parse(z.object({
    sub: z.string().min(1), email: z.string().min(1), email_verified: z.literal(true)
  }), await request('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { Authorization: `Bearer ${access_token}` }
  }));
  return { sub, email, refreshToken: refresh_token, accessToken: access_token };
}

/** Get a short-lived bearer for one sync or settings operation. */
export async function refreshAccessToken(refreshToken: string): Promise<string> {
  return (await grant({ grant_type: 'refresh_token', refresh_token: refreshToken })).access_token;
}

export type RevokeResult = { ok: true } | { ok: false; status: number };

/** Best effort: never throws, so local unlink or account deletion always completes.
 * Google answers 400 invalid_token when the grant was already revoked or expired. */
export async function revokeToken(token: string): Promise<RevokeResult> {
  try {
    const res = await fetch(REVOKE, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }).toString(), redirect: 'error', signal: AbortSignal.timeout(10_000)
    });
    if (res.ok) return { ok: true };
    const payload: unknown = await res.json().catch(() => null);
    if (res.status === 400 && z.object({ error: z.literal('invalid_token') }).safeParse(payload).success) return { ok: true };
    return { ok: false, status: res.status };
  } catch {
    return { ok: false, status: 502 };
  }
}

const calendarPage = z.object({
  nextPageToken: z.string().optional(),
  items: z.array(z.object({
    id: z.string().min(1), summary: z.string().optional(), summaryOverride: z.string().optional(),
    accessRole: z.string(), dataOwner: z.string().optional(), primary: z.boolean().optional(),
    deleted: z.boolean().optional()
  })).default([])
});

export interface OwnedCalendar { id: string; name: string; primary: boolean }

/** Google permits multiple ACL owners. Only dataOwner proves ownership of a secondary calendar. */
export async function listCalendars(accessToken: string, email: string): Promise<OwnedCalendar[]> {
  const query = new URLSearchParams({
    minAccessRole: 'owner', showHidden: 'true', maxResults: '250',
    fields: 'nextPageToken,items(id,summary,summaryOverride,accessRole,dataOwner,primary,deleted)'
  });
  const calendars: OwnedCalendar[] = [];
  const pages = new Set<string>();
  for (;;) {
    const { items, nextPageToken } = parse(calendarPage, await request(`${CALENDAR}/users/me/calendarList?${query}`, {
      headers: { Authorization: `Bearer ${accessToken}` }
    }));
    for (const item of items) {
      if (item.deleted || item.accessRole !== 'owner') continue;
      if (!item.primary && item.dataOwner?.toLowerCase() !== email.toLowerCase()) continue;
      calendars.push({ id: item.id, name: item.summaryOverride || item.summary || item.id, primary: !!item.primary });
    }
    if (!nextPageToken) break;
    if (pages.has(nextPageToken)) throw new GoogleCalendarError(502);
    pages.add(nextPageToken);
    query.set('pageToken', nextPageToken);
  }
  if (!calendars.some(item => item.primary)) throw new GoogleCalendarError(403);
  return calendars;
}

const eventTime = z.object({ dateTime: z.string(), timeZone: z.string() });
const eventSchema = z.object({
  summary: z.string(), description: z.string(), location: z.string(), start: eventTime, end: eventTime,
  extendedProperties: z.object({ private: z.object({ daodaoId: z.string() }) })
});
export type CalendarEvent = z.infer<typeof eventSchema>;
const remoteSchema = eventSchema.partial().extend({
  etag: z.string().min(1), status: z.string().optional(),
  start: eventTime.partial().optional(), end: eventTime.partial().optional(),
  extendedProperties: z.object({ private: z.object({ daodaoId: z.string().optional() }).optional() }).optional()
});
export type RemoteEvent = z.infer<typeof remoteSchema>;

/** No generic event listing operation. Only address an allocated platform ID. */
async function eventRequest(
  accessToken: string, calendarId: string, eventId: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE', body?: CalendarEvent, etag?: string
): Promise<unknown> {
  if (!/^[a-v0-9]{5,1024}$/.test(eventId) || !calendarId || /^\.{1,2}$/.test(calendarId)) {
    throw new GoogleCalendarError(400);
  }
  const path = `${CALENDAR}/calendars/${encodeURIComponent(calendarId)}/events`;
  const url = new URL(method === 'POST' ? path : `${path}/${eventId}`);
  if (method === 'GET') {
    url.searchParams.set('fields', 'etag,status,summary,description,location,start,end,extendedProperties/private');
  } else if (method !== 'DELETE') {
    url.searchParams.set('fields', 'id');
  }
  const headers: Record<string, string> = { Authorization: `Bearer ${accessToken}` };
  if (method === 'DELETE' || method === 'PATCH') {
    if (!etag || etag === '*') throw new GoogleCalendarError(400);
    headers['If-Match'] = etag;
  }
  if (body) headers['Content-Type'] = 'application/json';
  const payload = body && parse(eventSchema, body);
  return request(url.href, {
    method, headers,
    body: payload && JSON.stringify(method === 'POST' ? { ...payload, id: eventId } : payload)
  });
}

/** Read only mapped fields. Deleted resources can be tombstones without an etag. */
export async function getEvent(accessToken: string, calendarId: string, eventId: string): Promise<RemoteEvent | null> {
  try {
    const result = await eventRequest(accessToken, calendarId, eventId, 'GET');
    if (z.object({ status: z.literal('cancelled') }).safeParse(result).success) return null;
    return parse(remoteSchema, result);
  } catch (error) {
    if (error instanceof GoogleCalendarError && [404, 410].includes(error.status)) return null;
    throw error;
  }
}

/** Preserve caller-assigned event IDs across uncertain insert responses. */
export async function insertEvent(accessToken: string, calendarId: string, eventId: string, body: CalendarEvent): Promise<void> {
  const result = await eventRequest(accessToken, calendarId, eventId, 'POST', body);
  parse(z.object({ id: z.literal(eventId) }), result);
}

/** Update only the synchronized fields and fail if ownership proof is stale. */
export async function patchEvent(
  accessToken: string, calendarId: string, eventId: string, body: CalendarEvent, etag: string
): Promise<void> {
  const result = await eventRequest(accessToken, calendarId, eventId, 'PATCH', body, etag);
  parse(z.object({ id: z.literal(eventId) }), result);
}

/** Remove a previously verified copy without deleting a concurrently changed version. */
export async function deleteEvent(accessToken: string, calendarId: string, eventId: string, etag: string): Promise<void> {
  await eventRequest(accessToken, calendarId, eventId, 'DELETE', undefined, etag);
}
