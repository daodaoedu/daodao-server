import '../config/openapi-registry';
import express, { type NextFunction, type Request, type Response } from 'express';
import * as jwt from 'jsonwebtoken';
import request, { type Test } from 'supertest';
import { prismaMock } from '../../tests/utils/prisma-mock';

const mockRedisValues = new Map<string, string>();
jest.mock('../services/database/redis.service', () => {
  const path = process.env.LIGHTHOUSE_MCP_TEST_REDIS_SOCKET;
  if (path) {
    const { default: Redis } = jest.requireActual<typeof import('ioredis')>('ioredis');
    const client = new Redis({ path, maxRetriesPerRequest: 0 });
    return { __esModule: true, default: client, redisDisconnect: async (): Promise<void> => { await client.quit(); } };
  }
  const store = {
    set: async (key: string, value: string, ...options: string[]): Promise<string | null> => {
      if (options.includes('NX') && mockRedisValues.has(key)) return null;
      mockRedisValues.set(key, value);
      return 'OK';
    },
    get: async (key: string): Promise<string | null> => mockRedisValues.get(key) ?? null,
    del: async (key: string): Promise<number> => Number(mockRedisValues.delete(key)),
    eval: async (_script: string, _count: number, key: string): Promise<string | null> => {
      const value = mockRedisValues.get(key);
      mockRedisValues.delete(key);
      return value ?? null;
    }
  };
  return { __esModule: true, default: store, redisDisconnect: async (): Promise<void> => undefined };
});
jest.mock('../services/database/prisma.service', () => ({ prisma: prismaMock }));
jest.mock('../controllers/cohort-feed.controller', () => ({
  cohortFeedController: {
    getMcp: () => (req: Request, res: Response): void => {
      res.json({ success: true, data: { subject: req.user?.id, items: [{ note: 'SYNTHETIC_COACH_NOTE' }] } });
    }
  }
}));
jest.mock('../middleware/cohort-content-lifecycle.middleware', () => ({
  enforceCohortContentLifecycle: (_req: Request, _res: Response, next: NextFunction): void => next()
}));

import { authenticateJWT } from '../middleware/auth';
import { globalErrorHandler } from '../middleware/error.middleware';
import { sanitizeRequestBodyForLogging, shouldLogRequestBody } from '../middleware/logging.middleware';
import { createLighthouseMcpRouter } from '../routes/lighthouse-mcp.routes';
import { redisDisconnect } from '../services/database/redis.service';

const path = '/api/v1/lighthouse-mcp';
const feed = `${path}/programs/67/cohorts/151/feed?from=2026-11-30&to=2026-12-06`;
const secret = 'S'.repeat(43);
const origin = 'https://app-dev.daodao.so';
const transactionId = 'A'.repeat(43);
const app = express();
app.use(express.json());
const router = createLighthouseMcpRouter({ NODE_ENV: 'dev', LIGHTHOUSE_MCP_CLIENT_SECRET: secret });
if (!router) throw new Error('Test did not mount the Lighthouse MCP route');
app.use(path, router);
app.get('/normal-auth-only', authenticateJWT, (_req, res) => {
  res.sendStatus(204);
});
app.use(globalErrorHandler);

function login(actorId: number): string {
  return `Bearer ${jwt.sign({ id: actorId }, process.env.JWT_SECRET ?? '')}`;
}

function consent(auth: string, id = transactionId): Test {
  return request(app).post(`${path}/consent`).set('Origin', origin).set('Authorization', auth).send({ transactionId: id });
}

function exchange(code: string, id = transactionId, suppliedSecret = secret): Test {
  return request(app).post(`${path}/grants`).set('x-lighthouse-mcp-client-secret', suppliedSecret)
    .send({ code, transactionId: id });
}

async function grant(actorId: number): Promise<{ auth: string; subject: string }> {
  const approval = await consent(login(actorId));
  expect(approval.status).toBe(200);
  expect(approval.headers['cache-control']).toBe('no-store');
  const response = await exchange(approval.body.data.code);
  expect(response.status).toBe(200);
  const { subject, accessToken, expiresAt } = response.body.data;
  expect(expiresAt).toBeGreaterThan(Date.now());
  return { auth: `Bearer ${accessToken}`, subject };
}

beforeEach(() => {
  mockRedisValues.clear();
  prismaMock.organization_members.findFirst.mockResolvedValue({ id: 11 } as never);
  prismaMock.cohorts.findFirst.mockResolvedValue({ id: 151 } as never);
});

afterAll(async () => {
  await redisDisconnect();
});

it('keeps the routes unmounted outside dev or without a configured strong-format secret', () => {
  for (const env of [
    { NODE_ENV: 'prod', LIGHTHOUSE_MCP_CLIENT_SECRET: secret },
    { NODE_ENV: 'dev' },
    { NODE_ENV: 'dev', LIGHTHOUSE_MCP_CLIENT_SECRET: 'short' }
  ]) {
    expect(createLighthouseMcpRouter(env)).toBeNull();
  }
});

it('rejects an untrusted origin, browser-supplied actor, and nonmember consent', async () => {
  const crossOrigin = await request(app).post(`${path}/consent`).set('Authorization', login(40))
    .set('Origin', 'https://app.daodao.so').send({ transactionId });
  expect(crossOrigin.status).toBe(403);
  const forgedActor = await request(app).post(`${path}/consent`).set('Authorization', login(40))
    .set('Origin', origin).send({ transactionId, actorId: 42 });
  expect(forgedActor.status).toBe(400);
  prismaMock.organization_members.findFirst.mockResolvedValueOnce(null);
  const nonmember = await consent(login(40));
  expect(nonmember.status).toBe(403);
  expect(nonmember.body.data).toBeNull();
});

it('only the confidential client can exchange a matching transaction, once even in parallel', async () => {
  const approval = await consent(login(40));
  const code = approval.body.data.code;
  expect(approval.body.data.accessToken).toBeUndefined();
  expect((await exchange(code, transactionId, 'incorrect')).status).toBe(401);
  expect((await exchange(code, 'B'.repeat(43))).status).toBe(401);
  const outcomes = await Promise.all([exchange(code), exchange(code)]);
  expect(outcomes.map(({ status }) => status).sort()).toEqual([200, 401]);
  expect(outcomes.find(({ status }) => status === 200)?.body.data.subject).toBe('40');
});

it('limits delegated access to the original actor and active organization 9 membership', async () => {
  const actor = await grant(40);
  const other = await grant(42);
  expect(actor.subject).toBe('40');
  expect(other.subject).toBe('42');
  expect((await request(app).get(feed).set('Authorization', login(42))).status).toBe(401);
  expect((await request(app).get('/normal-auth-only').set('Authorization', actor.auth)).status).toBe(401);
  expect((await request(app).get('/normal-auth-only').set('Authorization', login(40))).status).toBe(204);
  expect((await request(app).get(feed.split('?')[0]).set('Authorization', actor.auth)).status).toBe(400);
  expect((await request(app).get(`${feed}&offset=1`).set('Authorization', actor.auth)).status).toBe(400);
  expect((await request(app).get(feed.replace('2026-12-06', '2026-12-31')).set('Authorization', actor.auth)).status).toBe(400);
  const allowed = await request(app).get(feed).set('Authorization', actor.auth);
  expect(allowed.status).toBe(200);
  expect(allowed.body.data.subject).toBe(40);
  expect(prismaMock.cohorts.findFirst).toHaveBeenCalledWith({
    where: expect.objectContaining({
      id: 151,
      program_id: 67,
      program: expect.objectContaining({
        organization_id: 9,
        organization: expect.objectContaining({
          status: 'active',
          organization_members: { some: expect.objectContaining({ user_id: 40 }) }
        })
      })
    }),
    select: { id: true }
  });

  prismaMock.cohorts.findFirst.mockResolvedValueOnce(null);
  const denied = await request(app).get(feed).set('Authorization', other.auth);
  expect(denied.status).toBe(403);
  expect(denied.text).not.toContain('SYNTHETIC_COACH_NOTE');
  expect((await request(app).patch(feed).set('Authorization', actor.auth)).status).toBe(404);
});

it('revokes one bearer and separately invalidates every existing grant and code for the owner', async () => {
  const actor = await grant(40);
  const sibling = await grant(40);
  const other = await grant(42);
  const pending = await consent(login(40));
  expect((await request(app).post(`${path}/revoke`).set('Authorization', actor.auth)).status).toBe(204);
  expect((await request(app).get(feed).set('Authorization', actor.auth)).status).toBe(401);
  expect((await request(app).get(feed).set('Authorization', sibling.auth)).status).toBe(200);

  const revokeAll = await request(app).post(`${path}/revoke-all`)
    .set('Authorization', login(40)).set('Origin', origin).send({});
  expect(revokeAll.status).toBe(204);
  expect((await request(app).get(feed).set('Authorization', sibling.auth)).status).toBe(401);
  expect((await exchange(pending.body.data.code)).status).toBe(401);
  expect((await request(app).get(feed).set('Authorization', other.auth)).status).toBe(200);
  const newGrant = await grant(40);
  expect((await request(app).get(feed).set('Authorization', newGrant.auth)).status).toBe(200);
});

it('does not include credential bodies in normal or error request logs', () => {
  expect(shouldLogRequestBody(`${path}/grants`, 'POST')).toBe(false);
  expect(sanitizeRequestBodyForLogging(`${path}/grants`, { code: 'SYNTHETIC_AUTH_CODE' })).toBe('[REDACTED]');
});
