/** #663: unlink and account deletion revoke the Google grant, then remove every local calendar record. */
import { resetEnvelopeEncryptionConfigForTests } from '../../config/envelope-encryption.config';
import { encryptToken, revokeToken } from '../google-calendar-client';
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
jest.mock('../google-calendar-client', () => ({ ...jest.requireActual('../google-calendar-client'), revokeToken: jest.fn() }));
jest.mock('../logging/logger.service', () => ({ loggerService: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../cohort-anonymization.service', () => ({ anonymizeCohortEnrollments: jest.fn() }));
jest.mock('../cohort-resource-author-anonymization.service', () => ({ anonymizeCohortResourceAuthors: jest.fn() }));
jest.mock('../auth/session-validity.service', () => ({ sessionValidityService: { updateCachedUserStatus: jest.fn() } }));

const revoke = jest.mocked(revokeToken);
const warn = jest.mocked(loggerService.warn);
const REFRESH = 'refresh-token-very-secret';
const env = process.env;

function seed(userId = 5, cipher?: string): void {
  tables.google_calendar_oauth = [{ user_id: userId, state_hash: 'h', verifier: 'v' }];
  tables.google_calendar_links = [{
    user_id: userId, subject: 'google-sub', email: 'me@example.org', calendar_id: 'primary',
    refresh_cipher: cipher ?? encryptToken(`${userId}:google-sub`, REFRESH)
  }];
  tables.google_calendar_events = [
    { user_id: userId, subject: 'google-sub', calendar_id: 'primary', session_id: 1, event_id: 'aaaaa' },
    { user_id: userId, subject: 'google-sub', calendar_id: 'primary', session_id: 2, event_id: 'bbbbb' },
    { user_id: 99, subject: 'other', calendar_id: 'primary', session_id: 1, event_id: 'ccccc' }
  ];
}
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
  warn.mockReset();
});
afterAll(() => {
  process.env = env;
  resetEnvelopeEncryptionConfigForTests();
});

describe('changeCalendar(unlink)', () => {
  it('revokes the decrypted refresh token before deleting oauth, link and event mappings', async () => {
    seed();
    await changeCalendar(5, 'unlink');
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith(REFRESH);
    expect(calls[0]).toBe('revoke');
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
