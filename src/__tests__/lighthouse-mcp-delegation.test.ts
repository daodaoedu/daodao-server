import '../config/openapi-registry';
import express, { Router, type Request, type Response } from 'express';
import * as jwt from 'jsonwebtoken';
import request, { type Test } from 'supertest';
import { prismaMock } from '../../tests/utils/prisma-mock';

const mockRedisValues = new Map<string, string>();
jest.mock('../services/database/redis.service', () => {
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
jest.mock('../services/auth/login-token.service', () => ({
  verifyLoginToken: async (token: string): Promise<unknown> => {
    const { UnauthorizedError } = jest.requireActual('../middleware/error.middleware');
    try {
      return jest.requireActual<typeof import('jsonwebtoken')>('jsonwebtoken').verify(token, process.env.JWT_SECRET ?? '');
    } catch {
      throw new UnauthorizedError('無效的認證令牌');
    }
  }
}));

import { authenticateAny } from '../middleware/auth';
import { globalErrorHandler } from '../middleware/error.middleware';
import { createLighthouseMcpDelegation, matchDelegatedRoute } from '../middleware/lighthouse-mcp-delegation.middleware';
import { createLighthouseMcpRouter } from '../routes/lighthouse-mcp.routes';

const mcpPath = '/api/v1/lighthouse-mcp';
const lighthouse = '/api/v1/lighthouse';
const secret = 'S'.repeat(43);
const origin = 'https://app-dev.daodao.so';
const transactionId = 'A'.repeat(43);
const env = { NODE_ENV: 'dev', LIGHTHOUSE_MCP_CLIENT_SECRET: secret };

// 以一個最小的燈塔路由替身驗證「委派身分 → authenticateAny → 下游看到同一位使用者」。
const downstream = Router();
downstream.use(authenticateAny);
downstream.all(/.*/, (req: Request, res: Response) => {
  res.json({ success: true, data: { actorId: req.user?.id, roles: req.user?.roles ?? null } });
});

const app = express();
app.use(express.json());
const mcpRouter = createLighthouseMcpRouter(env);
const delegation = createLighthouseMcpDelegation(env);
if (!mcpRouter || !delegation) throw new Error('Test did not mount the Lighthouse MCP delegation');
app.use(mcpPath, mcpRouter);
app.use(lighthouse, delegation);
app.use(lighthouse, downstream);
app.use(globalErrorHandler);

function login(actorId: number): string {
  return `Bearer ${jwt.sign({ id: actorId }, process.env.JWT_SECRET ?? '')}`;
}

function consent(actorId: number, scopes?: unknown): Test {
  return request(app).post(`${mcpPath}/consent`).set('Origin', origin).set('Authorization', login(actorId))
    .send(scopes === undefined ? { transactionId } : { transactionId, scopes });
}

async function grant(actorId: number, scopes?: string[]): Promise<{ auth: string; scopes: string[] }> {
  const approval = await consent(actorId, scopes);
  expect(approval.status).toBe(200);
  const exchanged = await request(app).post(`${mcpPath}/grants`).set('x-lighthouse-mcp-client-secret', secret)
    .send({ transactionId, code: approval.body.data.code });
  expect(exchanged.status).toBe(200);
  return { auth: `Bearer ${exchanged.body.data.accessToken}`, scopes: exchanged.body.data.scopes };
}

const manageScopes = ['checkins:read', 'lighthouse:manage'];

beforeEach(() => {
  mockRedisValues.clear();
  prismaMock.organization_members.findFirst.mockResolvedValue({ id: 11 } as never);
  prismaMock.programs.findFirst.mockResolvedValue({ id: 67 } as never);
  prismaMock.cohorts.findFirst.mockResolvedValue({ id: 151 } as never);
});

it('stays disabled outside dev or without the shared client secret', () => {
  expect(createLighthouseMcpDelegation({ NODE_ENV: 'prod', LIGHTHOUSE_MCP_CLIENT_SECRET: secret })).toBeNull();
  expect(createLighthouseMcpDelegation({ NODE_ENV: 'dev' })).toBeNull();
});

it('issues read-only grants by default and only adds management when the user consents to it', async () => {
  expect((await grant(40)).scopes).toEqual(['checkins:read']);
  expect((await grant(40, manageScopes)).scopes).toEqual(manageScopes);
  expect((await consent(40, ['lighthouse:manage'])).status).toBe(400);
  expect((await consent(40, ['checkins:read', 'checkins:read'])).status).toBe(400);
  expect((await consent(40, ['checkins:read', 'lighthouse:admin'])).status).toBe(400);
});

it('rejects read-only, unknown and revoked delegated credentials on management routes', async () => {
  const readOnly = await grant(40);
  const denied = await request(app).get(`${lighthouse}/programs?organizationId=9`).set('Authorization', readOnly.auth);
  expect(denied.status).toBe(403);
  expect(denied.body.data?.actorId).toBeUndefined();
  expect((await request(app).get(`${lighthouse}/programs?organizationId=9`).set('Authorization', `Bearer ${'Z'.repeat(43)}`)).status).toBe(401);

  const manager = await grant(40, manageScopes);
  expect((await request(app).post(`${mcpPath}/revoke`).set('Authorization', manager.auth)).status).toBe(204);
  expect((await request(app).get(`${lighthouse}/programs?organizationId=9`).set('Authorization', manager.auth)).status).toBe(401);
});

it('acts as the consenting user without website roles on allow-listed organization 9 routes', async () => {
  const manager = await grant(40, manageScopes);
  const listed = await request(app).get(`${lighthouse}/programs?organizationId=9`).set('Authorization', manager.auth);
  expect(listed.status).toBe(200);
  expect(listed.body.data).toEqual({ actorId: 40, roles: [] });
  expect(listed.headers['cache-control']).toBe('no-store');

  const patched = await request(app).patch(`${lighthouse}/programs/67/cohorts/151`).set('Authorization', manager.auth).send({ name: 'x' });
  expect(patched.status).toBe(200);
  expect(prismaMock.cohorts.findFirst).toHaveBeenLastCalledWith({
    where: { id: 151, program_id: 67, program: { organization_id: 9 } }, select: { id: true }
  });
  const bound = await request(app).put(`${lighthouse}/organizations/9/templates/5/cohorts/151`).set('Authorization', manager.auth).send({});
  expect(bound.status).toBe(200);
  expect(prismaMock.cohorts.findFirst).toHaveBeenLastCalledWith({
    where: { id: 151, program: { organization_id: 9 } }, select: { id: true }
  });
});

it('blocks other organizations, unlisted operations and non-members', async () => {
  const manager = await grant(40, manageScopes);
  const as = (test: Test): Test => test.set('Authorization', manager.auth);
  expect((await as(request(app).get(`${lighthouse}/programs?organizationId=10`))).status).toBe(403);
  expect((await as(request(app).post(`${lighthouse}/programs`).send({ organizationId: 10, name: 'x' }))).status).toBe(403);
  expect((await as(request(app).get(`${lighthouse}/organizations/10/templates`))).status).toBe(403);
  // 需求明定不可刪除參與者；私訊、成員管理等也不在白名單內。
  expect((await as(request(app).delete(`${lighthouse}/programs/67/cohorts/151/members/3`))).status).toBe(403);
  expect((await as(request(app).post(`${lighthouse}/programs/67/cohorts/151/participants/3/messages`).send({}))).status).toBe(403);
  expect((await as(request(app).delete(`${lighthouse}/organizations/9/members/3`))).status).toBe(403);

  prismaMock.programs.findFirst.mockResolvedValueOnce(null);
  expect((await as(request(app).patch(`${lighthouse}/programs/99`).send({ name: 'x' }))).status).toBe(403);
  prismaMock.cohorts.findFirst.mockResolvedValueOnce(null);
  expect((await as(request(app).get(`${lighthouse}/programs/67/cohorts/999`))).status).toBe(403);
  prismaMock.organization_members.findFirst.mockResolvedValueOnce(null);
  expect((await as(request(app).get(`${lighthouse}/organizations/9`))).status).toBe(403);
});

it('leaves normal website logins untouched', async () => {
  const response = await request(app).get(`${lighthouse}/programs?organizationId=10`).set('Authorization', login(42));
  expect(response.status).toBe(200);
  expect(response.body.data.actorId).toBe(42);
});

it('matches only the management API paths the MCP tools use', () => {
  expect(matchDelegatedRoute('GET', '/programs/67/cohorts/151/participants')?.ids).toEqual([67, 151]);
  expect(matchDelegatedRoute('DELETE', '/organizations/9/archive/programs/5')?.ids).toEqual([5]);
  expect(matchDelegatedRoute('POST', '/organizations/9/archive/programs/5/restore')).toBeNull();
  expect(matchDelegatedRoute('DELETE', '/programs/67/cohorts/151/join-token')).toBeNull();
  expect(matchDelegatedRoute('GET', '/admin/organizations')).toBeNull();
  expect(matchDelegatedRoute('PATCH', '/programs/999999999')?.ids).toEqual([999999999]);
  expect(matchDelegatedRoute('PATCH', '/programs/4000000000')).toBeNull();
});
