import express, { type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import jwt from 'jsonwebtoken';

// App login (server#338 / #416 / #536). The production auth router, controllers,
// JWT/session/refresh services and auth-code store run unchanged against an
// in-memory Redis/DB fixture; only the infrastructure clients are replaced.
jest.unmock('../../services/auth/session-validity.service');
jest.mock('ioredis', () => ({ __esModule: true, default: class RedisStub {
  status = 'ready';
  on(): void { /* No external connection. */ }
  disconnect(): void { /* No external connection. */ }
} }));
jest.mock('../../services/database/prisma.service', () => ({
  prisma: {
    users: { findUnique: jest.fn(), update: jest.fn() },
    user_permissions: { findMany: jest.fn() },
    temp_users: { findUnique: jest.fn() },
  },
}));
jest.mock('../../services/auth/oauth.service', () => ({
  authenticateGoogle: jest.fn(), authenticateGoogleCallback: jest.fn(),
}));
jest.mock('../dev-login.routes', () => ({ createDevLoginRouter: (): null => null }));
jest.mock('../../services/persona.service', () => ({
  personaService: { incrementSession: jest.fn(async () => undefined) },
}));

import authRouter from '../auth.routes';
import { authenticate } from '../../middleware/auth';
import { globalErrorHandler } from '../../middleware/error.middleware';
import { jwtService } from '../../services/jwt.service';
import { storeAuthCode } from '../../services/auth/auth-code.service';
import { adminUserService } from '../../services/admin-user.service';
import { prisma } from '../../services/database/prisma.service';
import { redis } from '../../services/database/redis.service';

const USER_ID = 5150;
const EXTERNAL_ID = 'ext-5150';
type Row = {
  id: number; external_id: string; nickname: string; is_active: boolean | null;
  roles: { id: number; name: string } | null; user_positions: unknown[]; updated_at: Date;
  contacts: { email: string; photo_url: string } | null;
};
let dbUser: Row | null;
const store = new Map<string, string>();
const redisMock = redis as unknown as Record<'get' | 'set' | 'setex' | 'del' | 'mget' | 'eval', jest.Mock>;

function app(): express.Express {
  const server = express();
  server.use(express.json());
  server.use(cookieParser());
  server.use('/api/v1/auth', authRouter);
  server.get('/protected', authenticate, (req: Request, res: Response) => {
    res.json({ userId: req.user?.id });
  });
  server.use(globalErrorHandler);
  return server;
}

const bearer = (token: string): { Authorization: string } => ({ Authorization: `Bearer ${token}` });

/** Logs in the way the app does: googleCallback stores a login token behind a one-time code. */
async function appLogin(): Promise<request.Response> {
  const loginToken = jwtService.generateToken({ id: USER_ID, _id: EXTERNAL_ID, username: 'qa', isTemp: false });
  const code = `code-${Math.random().toString(36).slice(2)}`;
  await storeAuthCode(code, loginToken, 'state', false);
  return request(app()).post('/api/v1/auth/token').send({ code });
}

const refresh = (refreshToken: unknown): request.Test =>
  request(app()).post('/api/v1/auth/refresh').send({ refreshToken });

beforeEach(() => {
  store.clear();
  delete process.env.JWT_EXPIRATION;
  redisMock.get.mockImplementation(async (key: string) => store.get(key) ?? null);
  redisMock.mget.mockImplementation(async (...keys: Array<string | string[]>) =>
    keys.flat().map(key => store.get(key) ?? null));
  redisMock.set.mockImplementation(async (key: string, value: unknown, ...options: unknown[]) => {
    if (options.includes('NX') && store.has(key)) return null;
    store.set(key, String(value));
    return 'OK';
  });
  redisMock.setex.mockImplementation(async (key: string, _ttl: number, value: unknown) => {
    store.set(key, String(value));
    return 'OK';
  });
  redisMock.del.mockImplementation(async (...keys: string[]) => {
    keys.flat().forEach(key => store.delete(key));
    return 1;
  });
  // auth-code.service consumes the code with a GET+DEL script
  redisMock.eval = jest.fn(async (_script: string, _n: number, key: string) => {
    const value = store.get(key) ?? null;
    store.delete(key);
    return value;
  });
  dbUser = {
    id: USER_ID, external_id: EXTERNAL_ID, nickname: 'qa', is_active: true,
    roles: { id: 2, name: 'user' }, user_positions: [], updated_at: new Date(),
    contacts: { email: 'qa@example.test', photo_url: '' },
  };
  jest.mocked(prisma.users.findUnique).mockImplementation((async (args: { where: { id?: number; external_id?: string } }) => {
    if (!dbUser) return null;
    if (args.where.id === dbUser.id || args.where.external_id === dbUser.external_id) return { ...dbUser };
    return null;
  }) as never);
  jest.mocked(prisma.users.update).mockImplementation((async (args: { data: Partial<Row> }) => {
    Object.assign(dbUser as Row, args.data);
    return { ...dbUser };
  }) as never);
  jest.mocked(prisma.user_permissions.findMany).mockImplementation((async () => []) as never);
});

afterAll(() => {
  delete process.env.JWT_EXPIRATION;
});

describe('App token exchange returns a separate refresh token (server#338)', () => {
  it('returns a refresh token that differs from the access token and cannot be used to sign in', async () => {
    const exchanged = await appLogin();
    expect(exchanged.status).toBe(200);
    const { accessToken, refreshToken } = exchanged.body;
    expect(typeof refreshToken).toBe('string');
    expect(refreshToken).not.toBe(accessToken);

    expect((await request(app()).get('/protected').set(bearer(accessToken))).status).toBe(200);
    expect((await request(app()).get('/protected').set(bearer(refreshToken))).status).toBe(401);
    expect((await request(app()).get('/api/v1/auth/me').set(bearer(refreshToken))).status).toBe(401);
  });

  it('exchanges the refresh token for a new access token and a rotated refresh token', async () => {
    const { refreshToken } = (await appLogin()).body;

    const refreshed = await refresh(refreshToken);
    expect(refreshed.status).toBe(200);
    expect(refreshed.body).toMatchObject({ tokenType: 'Bearer' });
    expect(typeof refreshed.body.accessToken).toBe('string');
    expect(typeof refreshed.body.refreshToken).toBe('string');
    expect(refreshed.body.refreshToken).not.toBe(refreshToken);
    expect(refreshed.body.refreshToken).not.toBe(refreshed.body.accessToken);
    expect((await request(app()).get('/protected').set(bearer(refreshed.body.accessToken))).body)
      .toEqual({ userId: USER_ID });

    // The rotated token works once more; the spent one never does.
    expect((await refresh(refreshed.body.refreshToken)).status).toBe(200);
    expect((await refresh(refreshToken)).status).toBe(401);
  });

  it('only lets one of two concurrent uses of the same refresh token succeed', async () => {
    const { refreshToken } = (await appLogin()).body;
    const statuses = (await Promise.all([refresh(refreshToken), refresh(refreshToken)])).map(r => r.status).sort();
    expect(statuses).toEqual([200, 401]);
  });

  it('refuses an access token presented as a refresh token', async () => {
    const { accessToken } = (await appLogin()).body;
    expect((await refresh(accessToken)).status).toBe(401);
    expect((await refresh('not-a-jwt')).status).toBe(401);
  });

  it('refuses a refresh token after logout presented it', async () => {
    const { accessToken, refreshToken } = (await appLogin()).body;
    const loggedOut = await request(app()).post('/api/v1/auth/logout').set(bearer(accessToken)).send({ refreshToken });
    expect(loggedOut.status).toBe(200);
    expect((await refresh(refreshToken)).status).toBe(401);
  });

  it('refuses a refresh token once the account is deactivated', async () => {
    const { refreshToken } = (await appLogin()).body;
    await adminUserService.toggleUserStatus(USER_ID, false, 1);
    expect((await refresh(refreshToken)).status).toBe(401);
  });

  it('fails closed when Redis cannot record that the refresh token was used', async () => {
    const { refreshToken } = (await appLogin()).body;
    redisMock.set.mockImplementation(async () => { throw new Error('connect ECONNREFUSED'); });
    expect((await refresh(refreshToken)).status).toBe(503);
  });

  it('answers 503 instead of hanging when Redis does not respond', async () => {
    const { refreshToken } = (await appLogin()).body;
    redisMock.set.mockImplementation(() => new Promise(() => {}));
    const started = Date.now();
    expect((await refresh(refreshToken)).status).toBe(503);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('keeps the refresh token usable when issuing the new tokens fails', async () => {
    const { refreshToken } = (await appLogin()).body;
    jest.mocked(prisma.user_permissions.findMany).mockImplementationOnce((async () => {
      throw new Error('connection terminated');
    }) as never);

    const failed = await refresh(refreshToken);
    expect(failed.status).toBeGreaterThanOrEqual(500);

    // 失敗的那次沒有簽出新 token，原本的 refresh token 不應被作廢
    expect((await refresh(refreshToken)).status).toBe(200);
  });

  it('keeps the web cookie/Bearer refresh shape unchanged', async () => {
    const { accessToken } = (await appLogin()).body;
    const refreshed = await request(app()).post('/api/v1/auth/refresh').set(bearer(accessToken));
    expect(refreshed.status).toBe(200);
    expect(typeof refreshed.body.data.token).toBe('string');
  });
});

describe('expiresIn reports the real access-token lifetime (server#416)', () => {
  const remaining = (token: string): number =>
    (jwt.decode(token) as { exp: number }).exp - Math.floor(Date.now() / 1000);

  it('matches the exchanged access token expiry instead of a fixed 86400', async () => {
    const { accessToken, expiresIn } = (await appLogin()).body;
    expect(Math.abs(expiresIn - remaining(accessToken))).toBeLessThanOrEqual(2);
    expect(expiresIn).toBeGreaterThan(86400);
  });

  it('follows JWT_EXPIRATION, also on the refresh response', async () => {
    process.env.JWT_EXPIRATION = '6h';
    const exchanged = (await appLogin()).body;
    expect(Math.abs(exchanged.expiresIn - 21600)).toBeLessThanOrEqual(2);

    const refreshed = (await refresh(exchanged.refreshToken)).body;
    expect(Math.abs(refreshed.expiresIn - remaining(refreshed.accessToken))).toBeLessThanOrEqual(2);
    expect(Math.abs(refreshed.expiresIn - 21600)).toBeLessThanOrEqual(2);
  });
});

describe('JWT_EXPIRATION controls the login token lifetime (server#536)', () => {
  const lifetime = (token: string): number => {
    const { exp, iat } = jwt.decode(token) as { exp: number; iat: number };
    return exp - iat;
  };
  const sign = (): string => jwtService.generateToken({ id: USER_ID, _id: EXTERNAL_ID, isTemp: false });

  it('signs tokens with the configured lifetime', () => {
    process.env.JWT_EXPIRATION = '6h';
    expect(lifetime(sign())).toBe(6 * 3600);
    process.env.JWT_EXPIRATION = '3600';
    expect(lifetime(sign())).toBe(3600);
  });

  it('keeps 7 days when the variable is unset or blank', () => {
    expect(lifetime(sign())).toBe(7 * 86400);
    process.env.JWT_EXPIRATION = '  ';
    expect(lifetime(sign())).toBe(7 * 86400);
  });

  it('rejects a value it cannot parse instead of silently using 7 days', () => {
    process.env.JWT_EXPIRATION = 'seven days';
    expect(() => sign()).toThrow(/JWT_EXPIRATION/);
  });

  it('sets the auth cookie lifetime to match', async () => {
    process.env.JWT_EXPIRATION = '6h';
    const response = await appLogin();
    const cookies = ([] as string[]).concat(response.headers['set-cookie'] ?? []);
    expect(cookies.join('\n')).toMatch(/Max-Age=21600/);
  });
});
