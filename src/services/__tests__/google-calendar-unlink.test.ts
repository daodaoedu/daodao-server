/** #663: unlink and account deletion delete upcoming Dao Dao events, revoke the Google grant,
 * then remove every local calendar record. */
import { createHash } from 'node:crypto';
import { resetEnvelopeEncryptionConfigForTests } from '../../config/envelope-encryption.config';
import {
  deleteEvent, encryptToken, getEvent, GoogleCalendarError, refreshAccessToken, revokeToken, type RemoteEvent
} from '../google-calendar-client';
import { changeCalendar } from '../google-calendar.service';
import { loggerService } from '../logging/logger.service';
import { prisma } from '../database/prisma.service';
import { userService } from '../user.service';

type Row = { user_id: number; [key: string]: unknown };
const tables: Record<'google_calendar_oauth' | 'google_calendar_links' | 'google_calendar_events', Row[]> = {
  google_calendar_oauth: [], google_calendar_links: [], google_calendar_events: []
};
const calls: string[] = [];
const table = (name: keyof typeof tables) => ({
  findMany: async ({ where }: { where: { user_id: number } }) => tables[name].filter(r => r.user_id === where.user_id),
  findUnique: async ({ where }: { where: { user_id: number } }) => tables[name].find(r => r.user_id === where.user_id) ?? null,
  findFirst: async ({ where }: { where: { users: { external_id: string } } }) =>
    tables[name].find(r => `ext-${r.user_id}` === where.users.external_id) ?? null,
  deleteMany: async ({ where }: { where: { user_id: number } }) => {
    calls.push(`delete:${name}`);
    const before = tables[name].length;
    tables[name] = tables[name].filter(r => r.user_id !== where.user_id);
    return { count: before - tables[name].length };
  }
});
const noop = { deleteMany: async () => ({ count: 0 }), updateMany: async () => ({ count: 0 }) };

jest.mock('../database/prisma.service', () => {
  const tx = new Proxy({} as Record<string, unknown>, {
    get: (_, key: string) => {
      if (key === '$executeRaw') return async () => 0;
      if (key in tables) return table(key as keyof typeof tables);
      if (key === 'users') {
        return {
          findUnique: async ({ where }: { where: { external_id: string } }) =>
            where.external_id === 'ext-5' ? { id: 5, contact_id: null, basic_info_id: null, activity_stats_id: null, contacts: null } : null,
          delete: async ({ where }: { where: { id: number } }) => {
            calls.push('delete:users');
            // Mirror ON DELETE CASCADE.
            for (const name of Object.keys(tables) as (keyof typeof tables)[]) {
              tables[name] = tables[name].filter(r => r.user_id !== where.id);
            }
          }
        };
      }
      return noop;
    }
  });
  return { prisma: new Proxy(tx, { get: (target, key: string) => key === '$transaction' ? (fn: (t: unknown) => unknown) => fn(tx) : target[key] }) };
});
jest.mock('../google-calendar-client', () => ({
  ...jest.requireActual('../google-calendar-client'),
  revokeToken: jest.fn(), refreshAccessToken: jest.fn(), getEvent: jest.fn(), deleteEvent: jest.fn()
}));
jest.mock('../logging/logger.service', () => ({ loggerService: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../cohort-anonymization.service', () => ({ anonymizeCohortEnrollments: jest.fn() }));
jest.mock('../cohort-resource-author-anonymization.service', () => ({ anonymizeCohortResourceAuthors: jest.fn() }));
jest.mock('../auth/session-validity.service', () => ({ sessionValidityService: { updateCachedUserStatus: jest.fn() } }));

const revoke = jest.mocked(revokeToken);
const refresh = jest.mocked(refreshAccessToken);
const getRemote = jest.mocked(getEvent);
const deleteRemote = jest.mocked(deleteEvent);
const info = jest.mocked(loggerService.info);
const warn = jest.mocked(loggerService.warn);
const REFRESH = 'refresh-token-very-secret';
const env = process.env;

const ACCESS = 'access-token-very-secret';
const HOUR = 3_600_000;
/** Fake Google Calendar keyed by event id. Etags change on every user edit, as in Google. */
const google = new Map<string, RemoteEvent>();
// The private marker Dao Dao writes on each event it creates (extendedProperties.private.daodaoId).
const daodaoMarker = (r: Row): string => createHash('sha256')
  .update(JSON.stringify([r.user_id, r.subject, r.calendar_id, r.session_id, r.event_id])).digest('hex');
const eventRow = (userId: number, session: number, eventId: string, endsInHours: number): Row => ({
  user_id: userId, subject: 'google-sub', calendar_id: 'primary', session_id: session, event_id: eventId,
  ends_at: new Date(Date.now() + endsInHours * HOUR), confirmed: true
});

function seed(userId = 5, cipher?: string): void {
  tables.google_calendar_oauth = [{ user_id: userId, state_hash: 'h', verifier: 'v' }];
  tables.google_calendar_links = [{
    user_id: userId, subject: 'google-sub', email: 'me@example.org', calendar_id: 'primary',
    refresh_cipher: cipher ?? encryptToken(`${userId}:google-sub`, REFRESH)
  }];
  tables.google_calendar_events = [
    eventRow(userId, 1, 'aaaaa', 24), // upcoming
    eventRow(userId, 2, 'bbbbb', -24), // already ended
    eventRow(userId, 3, 'ddddd', 1), // ongoing (end still in the future)
    eventRow(99, 1, 'ccccc', 24)
  ];
  google.clear();
  for (const r of tables.google_calendar_events) {
    google.set(r.event_id as string, {
      etag: `"${r.event_id}-v1"`, summary: '島島讀書會｜第 1 次聚會',
      end: { dateTime: (r.ends_at as Date).toISOString(), timeZone: 'Asia/Taipei' },
      extendedProperties: { private: { daodaoId: daodaoMarker(r) } }
    });
  }
}
const userEdits = (eventId: string): void => {
  const event = google.get(eventId)!;
  google.set(eventId, { ...event, summary: '我自己改的', etag: `"${eventId}-v2"` });
};
const stillOnGoogle = (): string[] => [...google.keys()].sort();
const remaining = (userId = 5): number[] => (Object.keys(tables) as (keyof typeof tables)[])
  .map(name => tables[name].filter(r => r.user_id === userId).length);
const loggedText = (): string => JSON.stringify(warn.mock.calls);

beforeEach(() => {
  process.env = {
    ...env,
    GOOGLE_CALENDAR_ENCRYPTION_KEYS: JSON.stringify({ v1: Buffer.alloc(32, 7).toString('base64') }),
    GOOGLE_CALENDAR_ACTIVE_KEY_VERSION: 'v1'
  };
  resetEnvelopeEncryptionConfigForTests();
  calls.length = 0;
  revoke.mockReset().mockImplementation(async () => { calls.push('revoke'); return { ok: true }; });
  refresh.mockReset().mockResolvedValue(ACCESS);
  getRemote.mockReset().mockImplementation(async (_token, _calendar, id) => google.get(id) ?? null);
  deleteRemote.mockReset().mockImplementation(async (token, _calendar, id, etag) => {
    if (token !== ACCESS) throw new GoogleCalendarError(401, true);
    if (google.get(id)?.etag !== etag) throw new GoogleCalendarError(412);
    calls.push(`google-delete:${id}`);
    google.delete(id);
  });
  warn.mockReset();
  info.mockReset();
});
afterAll(() => {
  process.env = env;
  resetEnvelopeEncryptionConfigForTests();
});

describe('changeCalendar(unlink) Google events', () => {
  it('deletes upcoming and ongoing Dao Dao events but keeps ended ones, before revoking', async () => {
    seed();
    await changeCalendar(5, 'unlink');
    expect(refresh).toHaveBeenCalledWith(REFRESH);
    expect(stillOnGoogle()).toEqual(['bbbbb', 'ccccc']);
    expect(calls.indexOf('revoke')).toBeGreaterThan(Math.max(calls.indexOf('google-delete:aaaaa'), calls.indexOf('google-delete:ddddd')));
    expect(remaining()).toEqual([0, 0, 0]);
  });

  it('skips an event the user modified concurrently (etag changed) and one without the Dao Dao marker', async () => {
    seed();
    getRemote.mockImplementation(async (_token, _calendar, id) => {
      const event = google.get(id) ?? null;
      if (id === 'aaaaa') userEdits(id); // user saves an edit between our read and delete
      return event;
    });
    const ongoing = google.get('ddddd')!;
    google.set('ddddd', { ...ongoing, extendedProperties: { private: {} } });
    await changeCalendar(5, 'unlink');
    expect(stillOnGoogle()).toEqual(['aaaaa', 'bbbbb', 'ccccc', 'ddddd']);
    expect(google.get('aaaaa')?.summary).toBe('我自己改的');
    expect(revoke).toHaveBeenCalledWith(REFRESH);
    expect(remaining()).toEqual([0, 0, 0]);
  });

  it('still revokes and deletes rows when Google rejects the event delete, logging only id, counts and status', async () => {
    seed();
    deleteRemote.mockRejectedValue(new GoogleCalendarError(500));
    await expect(changeCalendar(5, 'unlink')).resolves.toBeUndefined();
    expect(revoke).toHaveBeenCalledWith(REFRESH);
    expect(remaining()).toEqual([0, 0, 0]);
    expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ userId: 5, failed: 2, statuses: [500] }));
    expect(loggedText()).not.toMatch(/very-secret|example\.org|讀書會/);
  });

  it('still revokes and deletes rows when the access token cannot be refreshed', async () => {
    seed();
    refresh.mockRejectedValue(new GoogleCalendarError(400, true));
    await changeCalendar(5, 'unlink');
    expect(deleteRemote).not.toHaveBeenCalled();
    expect(revoke).toHaveBeenCalledWith(REFRESH);
    expect(remaining()).toEqual([0, 0, 0]);
    expect(warn).toHaveBeenCalledWith(expect.any(String), { userId: 5, status: 400 });
  });
});

describe('changeCalendar(unlink)', () => {
  it('revokes the decrypted refresh token before deleting oauth, link and event mappings', async () => {
    seed();
    await changeCalendar(5, 'unlink');
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith(REFRESH);
    expect(calls.filter(c => c.startsWith('delete:'))).toHaveLength(3);
    expect(calls.findIndex(c => c.startsWith('delete:'))).toBeGreaterThan(calls.indexOf('revoke'));
    expect(remaining()).toEqual([0, 0, 0]);
    expect(remaining(99)).toEqual([0, 0, 1]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('still removes every local record when Google rejects the revoke, logging only user id and status', async () => {
    seed();
    revoke.mockResolvedValueOnce({ ok: false, status: 503 });
    await expect(changeCalendar(5, 'unlink')).resolves.toBeUndefined();
    expect(remaining()).toEqual([0, 0, 0]);
    expect(warn).toHaveBeenCalledWith(expect.any(String), { userId: 5, status: 503 });
    expect(stillOnGoogle()).toEqual(['bbbbb', 'ccccc']);
    expect(loggedText()).not.toContain(REFRESH);
  });

  it('skips revoke but still unlinks when the stored token cannot be decrypted', async () => {
    seed(5, encryptToken('5:other-sub', REFRESH));
    await changeCalendar(5, 'unlink');
    expect(revoke).not.toHaveBeenCalled();
    expect(remaining()).toEqual([0, 0, 0]);
    expect(warn).toHaveBeenCalledWith(expect.any(String), { userId: 5 });
    expect(loggedText()).not.toContain(REFRESH);
  });

  it('clears a pending authorization without calling Google when no link exists', async () => {
    seed();
    tables.google_calendar_links = [];
    await changeCalendar(5, 'unlink');
    expect(revoke).not.toHaveBeenCalled();
    expect(remaining()).toEqual([0, 0, 0]);
  });
});

describe('userService.deleteMe', () => {
  it('deletes upcoming Dao Dao events, keeps ended ones, then revokes before deleting the user', async () => {
    seed();
    await userService.deleteMe('ext-5');
    expect(stillOnGoogle()).toEqual(['bbbbb', 'ccccc']);
    const revokeAt = calls.indexOf('revoke');
    expect(calls.indexOf('google-delete:aaaaa')).toBeLessThan(revokeAt);
    expect(calls.indexOf('google-delete:ddddd')).toBeLessThan(revokeAt);
    expect(calls.indexOf('google-delete:aaaaa')).toBeGreaterThanOrEqual(0);
    expect(revokeAt).toBeLessThan(calls.indexOf('delete:users'));
  });

  it('still deletes the account when Google event deletion fails', async () => {
    seed();
    deleteRemote.mockRejectedValue(new GoogleCalendarError(503));
    await expect(userService.deleteMe('ext-5')).resolves.toMatchObject({ success: true });
    expect(revoke).toHaveBeenCalledWith(REFRESH);
    expect(calls).toContain('delete:users');
  });

  it('revokes the Google Calendar grant before deleting the user', async () => {
    seed();
    await userService.deleteMe('ext-5');
    expect(revoke).toHaveBeenCalledWith(REFRESH);
    expect(calls.indexOf('revoke')).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf('revoke')).toBeLessThan(calls.indexOf('delete:users'));
    expect(remaining()).toEqual([0, 0, 0]);
  });

  it('still deletes the account when revoke fails, without logging the token', async () => {
    seed();
    revoke.mockResolvedValueOnce({ ok: false, status: 400 });
    await expect(userService.deleteMe('ext-5')).resolves.toMatchObject({ success: true });
    expect(calls).toContain('delete:users');
    expect(warn).toHaveBeenCalledWith(expect.any(String), { userId: 5, status: 400 });
    expect(loggedText()).not.toContain(REFRESH);
  });

  it('does not call Google for users without a calendar link', async () => {
    seed();
    tables.google_calendar_links = [];
    await userService.deleteMe('ext-5');
    expect(revoke).not.toHaveBeenCalled();
    expect(calls).toContain('delete:users');
  });
});

// Keep the mocked module referenced so the import is not elided.
void prisma;
