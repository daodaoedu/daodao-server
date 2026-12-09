/**
 * daodaoedu/daodao-storage#103：temp_users 有 expires_at（storage migration 117）後，
 * 未完成註冊的臨時帳號要能過期清掉，而還在用的臨時帳號每次登入／refresh 都要延長 30 天。
 * 真 PostgreSQL（CI 與 pnpm test:local 以 .github/test-database.json 釘選的 storage schema 建庫），
 * 不 mock 資料庫與被測服務。只刪本檔建立的列。
 */
import { randomUUID } from 'node:crypto';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { prisma } from '../../database/prisma.service';
import { jwtService } from '../../jwt.service';
import { findOrCreateTempUser, findOrCreateTempUserFromApple } from '../auth.service';
import { refreshToken } from '../../../controllers/auth.controller';
import { createDevLoginRouter } from '../../../routes/dev-login.routes';
import { globalErrorHandler } from '../../../middleware/error.middleware';
import { processTempUserCleanupJob } from '../../../queues/temp-user-cleanup.worker';

jest.mock('../../email/email.service', () => ({ emailService: {} }));

const DAY_MS = 24 * 60 * 60 * 1000;
const TTL_DAYS = 30;
const run = randomUUID().replace(/-/g, '').slice(0, 12);
const createdIds: number[] = [];

type Fixture = { id: number; email: string };

/** 直接寫 DB 建一個「快要過期」或「已過期」的臨時帳號，模擬真實資料而不經被測程式 */
async function insertTempUser(label: string, expiresInMs: number, identity: { googleId?: string; appleId?: string } = {}): Promise<Fixture> {
  const email = `temp-expiry-${run}-${label}@example.test`;
  const expiresAt = new Date(Date.now() + expiresInMs);
  const rows = await prisma.$queryRaw<Array<{ id: number }>>`
    INSERT INTO temp_users (google_id, apple_id, email, name, expires_at)
    VALUES (${identity.googleId ?? null}, ${identity.appleId ?? null}, ${email}, ${label}, ${expiresAt})
    RETURNING id`;
  createdIds.push(rows[0].id);
  return { id: rows[0].id, email };
}

/** 讀 DB 實際值；不經 Prisma model，避免測試依賴被測的欄位對應 */
async function readExpiry(id: number): Promise<Date | null> {
  const rows = await prisma.$queryRaw<Array<{ expires_at: Date }>>`SELECT expires_at FROM temp_users WHERE id = ${id}`;
  return rows[0]?.expires_at ?? null;
}

/** 延長後的到期時間應落在「呼叫當下 + 30 天」附近（容許時鐘與執行時間誤差） */
function expectExtendedFrom(expiresAt: Date | null, calledAt: number): void {
  expect(expiresAt).not.toBeNull();
  const actual = expiresAt?.getTime() ?? Number.NaN;
  const expected = calledAt + TTL_DAYS * DAY_MS;
  expect(actual).toBeGreaterThanOrEqual(expected - 60_000);
  expect(actual).toBeLessThanOrEqual(expected + 60_000);
}

afterAll(async () => {
  await prisma.$executeRaw`DELETE FROM temp_users WHERE email LIKE ${`temp-expiry-${run}-%`}`;
  await prisma.$disconnect();
});

describe('temp user cleanup job', () => {
  it('deletes temporary accounts whose expires_at has passed and keeps the rest', async () => {
    const expired = await insertTempUser('expired', -DAY_MS);
    const justExpired = await insertTempUser('just-expired', -1000);
    const active = await insertTempUser('active', DAY_MS);

    const deleted = await processTempUserCleanupJob();

    expect(await readExpiry(expired.id)).toBeNull();
    expect(await readExpiry(justExpired.id)).toBeNull();
    expect(await readExpiry(active.id)).not.toBeNull();
    expect(deleted).toBeGreaterThanOrEqual(2);
  });
});

describe('temp user expiry is extended on sign-in', () => {
  it('Google sign-in of an existing temporary account pushes expires_at to 30 days from now', async () => {
    const googleId = `google-${run}`;
    const user = await insertTempUser('google', DAY_MS, { googleId });
    const calledAt = Date.now();

    await findOrCreateTempUser({ googleId, email: user.email, name: 'google' });

    expectExtendedFrom(await readExpiry(user.id), calledAt);
  });

  it('Apple sign-in of an existing temporary account pushes expires_at to 30 days from now', async () => {
    const appleId = `apple-${run}`;
    const user = await insertTempUser('apple', DAY_MS, { appleId });
    const calledAt = Date.now();

    await findOrCreateTempUserFromApple({ appleId, email: user.email, name: 'apple' });

    expectExtendedFrom(await readExpiry(user.id), calledAt);
  });

  it('dev-login (temp mode) of an existing temporary account pushes expires_at to 30 days from now', async () => {
    const secret = 'temp-expiry-dev-login-secret';
    const user = await insertTempUser('dev-login', DAY_MS, { googleId: `dev-${run}` });
    const app = express();
    app.use(express.json());
    const router = createDevLoginRouter({ env: { NODE_ENV: 'dev', DEV_LOGIN_SECRET: secret }, limiter: (_req, _res, next) => next() });
    if (!router) throw new Error('dev-login router should mount in dev with a secret');
    app.use('/api/v1/auth', router);
    app.use(globalErrorHandler);
    const calledAt = Date.now();

    const response = await request(app).post('/api/v1/auth/dev-login').set('x-dev-login-secret', secret).send({ email: user.email, mode: 'temp' });

    expect(response.status).toBe(200);
    expect(response.body.data.user.id).toBe(String(user.id));
    expectExtendedFrom(await readExpiry(user.id), calledAt);
  });

  it('refreshing a temporary account token pushes expires_at to 30 days from now', async () => {
    const user = await insertTempUser('refresh', DAY_MS);
    const token = jwtService.generateToken({ id: user.id, username: 'refresh', isTemp: true, roles: [], permissions: [] });
    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.post('/api/v1/auth/refresh', refreshToken);
    app.use(globalErrorHandler);
    const calledAt = Date.now();

    const response = await request(app).post('/api/v1/auth/refresh').set('Authorization', `Bearer ${token}`).send({});

    expect(response.status).toBe(200);
    expectExtendedFrom(await readExpiry(user.id), calledAt);
  });

  it('refreshing a token whose temporary account was already removed still answers as before and recreates nothing', async () => {
    const user = await insertTempUser('refresh-removed', DAY_MS);
    await prisma.$executeRaw`DELETE FROM temp_users WHERE id = ${user.id}`;
    const token = jwtService.generateToken({ id: user.id, username: 'refresh-removed', isTemp: true, roles: [], permissions: [] });
    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.post('/api/v1/auth/refresh', refreshToken);
    app.use(globalErrorHandler);

    const response = await request(app).post('/api/v1/auth/refresh').set('Authorization', `Bearer ${token}`).send({});

    expect(response.status).toBe(200);
    expect(await readExpiry(user.id)).toBeNull();
  });
});
