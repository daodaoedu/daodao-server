/**
 * 真 PostgreSQL 併發回歸（daodaoedu/daodao-server#342）。只操作 localhost 上本測試建立的獨立 schema。
 * TEMP_USER_RACE_DATABASE_URL=postgresql://test:test@127.0.0.1:<port>/daodao_test pnpm test --runInBand <本檔>
 * fixture 與 Google 版（temp-user-google-race.integration.test.ts）相同的 temp_users 欄位與 UNIQUE。
 */
import { randomUUID } from 'crypto';
import express from 'express';
import request from 'supertest';
import { PrismaClient, Prisma } from '../../../../generated/prisma';
import { asyncHandler, globalErrorHandler } from '../../../middleware/error.middleware';

let mockDbClient: unknown;
jest.mock('../../database/prisma.service', () => ({ get prisma(): unknown { return mockDbClient; } }));
jest.mock('../../user.service', () => ({ userService: {} }));
jest.mock('../../jwt.service', () => ({ jwtService: {} }));
jest.mock('../../logging/logger.service', () => ({ loggerService: {} }));
jest.mock('../../email/welcome-email.service', () => ({ sendWelcomeEmailInBackground: jest.fn() }));

import { findOrCreateTempUserFromApple } from '../auth.service';

const databaseUrl = process.env.TEMP_USER_RACE_DATABASE_URL;
const describeDatabase = databaseUrl ? describe : describe.skip;

describeDatabase('Apple temporary identity real PostgreSQL concurrency', () => {
  const schemaName = `temp_user_apple_race_${randomUUID().replace(/-/g, '')}`;
  let admin: PrismaClient;
  let database: PrismaClient;
  let afterRead: ((where: Prisma.temp_usersWhereInput | undefined) => Promise<void>) | undefined;

  beforeAll(async () => {
    if (!databaseUrl) throw new Error('TEMP_USER_RACE_DATABASE_URL is required');
    const target = new URL(databaseUrl);
    if (!['localhost', '127.0.0.1'].includes(target.hostname)) throw new Error('Only a local disposable PostgreSQL is allowed');
    admin = new PrismaClient({ datasourceUrl: target.toString() });
    await admin.$executeRawUnsafe(`CREATE SCHEMA "${schemaName}"`);
    target.searchParams.set('schema', schemaName);
    database = new PrismaClient({ datasourceUrl: target.toString() });
    await database.$executeRawUnsafe(`CREATE TABLE "temp_users" (
      "id" SERIAL PRIMARY KEY,
      "google_id" VARCHAR(255) UNIQUE,
      "email" VARCHAR(255) NOT NULL UNIQUE,
      "apple_id" VARCHAR(255) UNIQUE,
      "name" VARCHAR(255) NOT NULL,
      "photo_url" TEXT,
      "verified_login_email" VARCHAR(255),
      "google_registration_email" VARCHAR(255),
      "created_date" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updated_date" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "expires_at" TIMESTAMPTZ NOT NULL DEFAULT (now() + INTERVAL '30 days')
    )`);
    mockDbClient = database.$extends({
      query: {
        temp_users: {
          async $allOperations({ operation, args, query }) {
            const result = await query(args);
            if ((operation === 'findFirst' || operation === 'findUnique') && result === null) {
              await afterRead?.(args.where);
            }
            return result;
          }
        }
      }
    });
  });

  beforeEach(async () => {
    afterRead = undefined;
    await database.temp_users.deleteMany();
  });

  afterAll(async () => {
    await database?.$disconnect();
    if (admin) {
      await admin.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await admin.$disconnect();
    }
  });

  /** Release only once every competing request has really read the absent email. */
  const raceAfterEmptyEmailReads = (count: number): void => {
    let remaining = count;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    afterRead = async (where): Promise<void> => {
      if (!where?.email || remaining === 0) return;
      remaining -= 1;
      if (remaining === 0) release();
      await gate;
    };
  };

  /** Test-only HTTP adapter: no real Apple token verification or new product route. */
  const httpHarness = (): express.Express => {
    const app = express();
    app.use(express.json());
    app.post('/test/apple-temp-user', asyncHandler(async (req, res) => {
      res.json(await findOrCreateTempUserFromApple(req.body));
    }));
    app.use(globalErrorHandler);
    return app;
  };

  it('serves concurrent same-subject HTTP requests as 200 with one identity', async () => {
    raceAfterEmptyEmailReads(3);
    const app = httpHarness();
    const responses = await Promise.all(Array.from({ length: 3 }, () => request(app).post('/test/apple-temp-user').send({
      appleId: 'http-same-apple', email: 'apple-same@example.test', name: '原始名稱'
    })));
    const rows = await database.temp_users.findMany();
    expect(rows).toHaveLength(1);
    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ success: true, data: { id: rows[0].id, apple_id: 'http-same-apple' } });
    }
  });

  it('returns one HTTP 200 and one domain 409 for distinct Apple subjects sharing an email', async () => {
    raceAfterEmptyEmailReads(2);
    const app = httpHarness();
    const responses = await Promise.all(['http-first-apple', 'http-second-apple'].map((appleId) => request(app)
      .post('/test/apple-temp-user').send({ appleId, email: 'apple-shared@example.test', name: '原始名稱' })));
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    const rejected = responses.find((response) => response.status === 409);
    expect(rejected?.body).toMatchObject({ success: false, error: { message: '此電子郵件已被使用' } });
    expect(await database.temp_users.count()).toBe(1);
  });
});
