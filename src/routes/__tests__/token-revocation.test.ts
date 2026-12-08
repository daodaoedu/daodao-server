import express, { type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import jwt from 'jsonwebtoken';

// Infrastructure only: the production auth router, controllers, middleware,
// session state and admin status service run unchanged against an in-memory
// DB/Redis fixture (tests/setup.ts stubs session state for other suites).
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

import authRouter from '../auth.routes';
import { authenticate, optionalAuth } from '../../middleware/auth';
import { globalErrorHandler } from '../../middleware/error.middleware';
import { jwtService } from '../../services/jwt.service';
import { adminUserService } from '../../services/admin-user.service';
import { prisma } from '../../services/database/prisma.service';
import { redis } from '../../services/database/redis.service';
import { getAuthCookieName } from '../../utils/cookie-config';

type Row = {
  id: number; external_id: string; nickname: string; is_active: boolean | null;
  roles: { id: number; name: string } | null; user_positions: unknown[]; updated_at: Date;
};

const USER_ID = 4242;
let dbUser: Row | null;
let dbPermissions: string[];
const store = new Map<string, string>();
const redisMock = redis as unknown as Record<'get' | 'set' | 'setex' | 'del' | 'mget', jest.Mock>;

function app(): express.Express {
  const server = express();
  server.use(express.json());
  server.use(cookieParser());
  server.use('/api/v1/auth', authRouter);
  server.get('/protected', authenticate, (req: Request, res: Response) => {
    res.json({ userId: req.user?.id });
  });
  server.get('/optional', optionalAuth, (req: Request, res: Response) => {
    res.json({ userId: req.user?.id ?? null });
  });
  server.use(globalErrorHandler);
  return server;
}

/** Login token as googleCallback/dev-login issue it; `device` keeps sessions distinct. */
function loginToken(device: string, claims: Record<string, unknown> = {}): string {
  return jwtService.generateToken({
    id: USER_ID, _id: 'ext-4242', username: 'qa', isTemp: false,
    roles: ['admin'], permissions: ['admin:all'], device, ...claims,
  });
}

const bearer = (token: string): { Authorization: string } => ({ Authorization: `Bearer ${token}` });

function redisUp(): void {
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
}

function redisDown(): void {
  for (const fn of Object.values(redisMock)) {
    fn.mockImplementation(async () => { throw new Error('connect ECONNREFUSED'); });
  }
}

beforeEach(() => {
  store.clear();
  redisUp();
  dbUser = {
    id: USER_ID, external_id: 'ext-4242', nickname: 'qa', is_active: true,
    roles: { id: 2, name: 'user' }, user_positions: [], updated_at: new Date(),
  };
  dbPermissions = ['practice:read'];
  jest.mocked(prisma.users.findUnique).mockImplementation((async (args: { where: { id?: number } }) =>
    (dbUser && args.where.id === dbUser.id ? { ...dbUser } : null)) as never);
  jest.mocked(prisma.users.update).mockImplementation((async (args: { data: Partial<Row> }) => {
    Object.assign(dbUser as Row, args.data);
    return { ...dbUser };
  }) as never);
  jest.mocked(prisma.user_permissions.findMany).mockImplementation((async () =>
    dbPermissions.map((name, index) => ({ permissions: { id: index + 1, name, description: null } }))) as never);
});

describe('deactivated accounts (server#199)', () => {
  it('rejects an existing token right after an admin deactivates the account', async () => {
    const token = loginToken('web');
    expect((await request(app()).get('/protected').set(bearer(token))).status).toBe(200);

    await adminUserService.toggleUserStatus(USER_ID, false, 1);

    expect((await request(app()).get('/protected').set(bearer(token))).status).toBe(401);
    expect((await request(app()).get('/api/v1/auth/me').set(bearer(token))).status).toBe(401);
    expect((await request(app()).get('/optional').set(bearer(token))).body).toEqual({ userId: null });

    await adminUserService.toggleUserStatus(USER_ID, true, 1);
    expect((await request(app()).get('/protected').set(bearer(token))).status).toBe(200);
  });

  it('rejects a token whose account is already inactive or deleted in the database', async () => {
    (dbUser as Row).is_active = false;
    expect((await request(app()).get('/protected').set(bearer(loginToken('a')))).status).toBe(401);

    store.clear();
    dbUser = null;
    expect((await request(app()).get('/protected').set(bearer(loginToken('b')))).status).toBe(401);
  });

  it('does not let a request that read the old status undo a concurrent deactivation', async () => {
    const token = loginToken('web');
    const findUser = jest.mocked(prisma.users.findUnique);
    const realLookup = findUser.getMockImplementation();
    // The status lookup reads "active", then an admin deactivates before the request caches it.
    findUser.mockImplementationOnce((async (args: { where: { id?: number } }) => {
      const stale = await (realLookup as (a: unknown) => Promise<Row | null>)(args);
      await adminUserService.toggleUserStatus(USER_ID, false, 1);
      return stale;
    }) as never);

    expect((await request(app()).get('/protected').set(bearer(token))).status).toBe(200);
    expect((await request(app()).get('/protected').set(bearer(token))).status).toBe(401);
  });

  it('lets a deactivated user log out and clears the auth cookie', async () => {
    const token = loginToken('web');
    (dbUser as Row).is_active = false;
    const response = await request(app()).post('/api/v1/auth/logout').set(bearer(token));
    expect(response.status).toBe(200);
    expect(String(response.headers['set-cookie'])).toContain(`${getAuthCookieName()}=;`);
  });

  it('logs out and revokes the token even when the account lookup fails', async () => {
    const token = loginToken('web');
    jest.mocked(prisma.users.findUnique).mockRejectedValue(new Error('database unavailable'));
    const response = await request(app()).post('/api/v1/auth/logout').set(bearer(token));
    expect(response.status).toBe(200);
    expect(String(response.headers['set-cookie'])).toContain(`${getAuthCookieName()}=;`);

    expect((await request(app()).get('/protected').set(bearer(token))).status).toBe(401);
  });

  it('still blocks deactivated accounts and admits active ones when Redis is down', async () => {
    redisDown();
    expect((await request(app()).get('/protected').set(bearer(loginToken('web')))).status).toBe(200);

    (dbUser as Row).is_active = false;
    expect((await request(app()).get('/protected').set(bearer(loginToken('web')))).status).toBe(401);
  });
});

describe('logout revokes the presented token (server#336)', () => {
  it('rejects a Bearer token after logout but keeps other sessions of the user', async () => {
    const mobile = loginToken('mobile');
    const web = loginToken('web');
    const logout = await request(app()).post('/api/v1/auth/logout').set(bearer(mobile));
    expect(logout.status).toBe(200);

    expect((await request(app()).get('/protected').set(bearer(mobile))).status).toBe(401);
    expect((await request(app()).get('/api/v1/auth/me').set(bearer(mobile))).status).toBe(401);
    expect((await request(app()).post('/api/v1/auth/refresh').set(bearer(mobile))).status).toBe(401);
    expect((await request(app()).get('/protected').set(bearer(web))).status).toBe(200);
  });

  it('rejects a cookie token replayed after logout', async () => {
    const cookie = `${getAuthCookieName()}=${loginToken('web')}`;
    expect((await request(app()).get('/protected').set('Cookie', cookie)).status).toBe(200);
    expect((await request(app()).post('/api/v1/auth/logout').set('Cookie', cookie)).status).toBe(200);
    expect((await request(app()).get('/protected').set('Cookie', cookie)).status).toBe(401);
  });

  it('revokes temporary-user tokens on logout too', async () => {
    const temp = jwtService.generateToken({ id: 77, username: 'guest', isTemp: true, roles: [], permissions: [] });
    expect((await request(app()).get('/protected').set(bearer(temp))).status).toBe(200);
    expect((await request(app()).post('/api/v1/auth/logout').set(bearer(temp))).status).toBe(200);
    expect((await request(app()).get('/protected').set(bearer(temp))).status).toBe(401);
  });
});

describe('refresh re-reads authorization from the database (server#768)', () => {
  it('issues a token with the current database roles and permissions', async () => {
    const response = await request(app()).post('/api/v1/auth/refresh').set(bearer(loginToken('web')));
    expect(response.status).toBe(200);

    const refreshed = jwt.decode(response.body.data.token) as Record<string, unknown>;
    expect(refreshed).toMatchObject({ id: USER_ID, _id: 'ext-4242', isTemp: false });
    expect(refreshed.roles).toEqual(['user']);
    expect(refreshed.permissions).toEqual(['practice:read']);
    expect((await request(app()).get('/protected').set(bearer(response.body.data.token))).status).toBe(200);
  });

  it('refuses to refresh a deactivated account', async () => {
    const token = loginToken('web');
    await adminUserService.toggleUserStatus(USER_ID, false, 1);
    const response = await request(app()).post('/api/v1/auth/refresh').set(bearer(token));
    expect(response.status).toBe(401);
    expect(response.body.data?.token).toBeUndefined();
  });
});
