/**
 * Regression: 2026-12-12 dev 冒煙發現 `POST /api/v1/practices/{數字 id}/checkins` 回 500，
 * body 夾帶 Prisma UUID 錯誤原文。打卡路由的 practice id 只接受 UUID（external_id），
 * 格式錯誤應回 400，且回應不可含 Prisma／堆疊等內部細節。
 *
 * 用真的 practice router、cohort lifecycle middleware 與 globalErrorHandler；
 * prisma 以「收到非 UUID 就像 PostgreSQL 一樣丟 P2023」的替身模擬資料庫行為。
 */
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { PrismaClientKnownRequestError } from '@prisma/client/runtime/library';
import { globalErrorHandler } from '../middleware/error.middleware';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRISMA_UUID_MESSAGE =
  'Invalid `prisma.practices.findUnique()` invocation:\n\nInconsistent column data: Error creating UUID, invalid character: expected an optional prefix of `urn:uuid:` followed by [0-9a-fA-F-], found `1` at 1';

jest.mock('../services/database/prisma.service', () => ({
  prisma: {
    practices: {
      findUnique: jest.fn(async ({ where }: { where: { external_id: string } }) => {
        if (!UUID_PATTERN.test(where.external_id)) {
          throw new PrismaClientKnownRequestError(PRISMA_UUID_MESSAGE, {
            code: 'P2023',
            clientVersion: 'test',
            meta: { modelName: 'practices', message: 'Error creating UUID, invalid character' },
          });
        }
        return null;
      }),
    },
  },
}));
jest.mock('../services/practice.service', () => ({}));
jest.mock('../services/practice-template.service', () => ({}));
jest.mock('../services/practice-checkin.service', () => ({
  practiceCheckInService: {
    getCheckIns: jest.fn(async () => { throw new Error('should not reach service with invalid id'); }),
  },
}));
jest.mock('../services/practice-interaction.service', () => ({}));
jest.mock('../services/encouragement.service', () => ({}));
jest.mock('../services/tag-prompt.service', () => ({}));
jest.mock('../services/id-converter.service', () => ({
  externalToInternalId: jest.fn(async () => 1),
}));
jest.mock('../middleware/multer.middleware', () => ({
  __esModule: true, default: { array: () => (_req: unknown, _res: unknown, next: () => void) => next() },
}));

import router from '../routes/practice.routes';

const app = express();
app.use(express.json());
app.use('/api/v1/practices', router);
app.use(globalErrorHandler);

const INTERNAL_MARKERS = ['prisma', 'Prisma', 'Inconsistent column data', 'Error creating UUID', 'invocation', 'P2023', 'stack', 'at '];

function token(id = 1): string {
  return jwt.sign({ id, isTemp: false, roles: ['user'] }, process.env.JWT_SECRET || '', { expiresIn: '5m' });
}

function expectNoInternalDetails(text: string): void {
  for (const marker of INTERNAL_MARKERS) expect(text).not.toContain(marker);
}

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('practice checkin routes reject non-UUID practice ids', () => {
  const cases: Array<[string, () => request.Test]> = [
    ['POST /:id/checkins', () => request(app).post('/api/v1/practices/123/checkins').set('Authorization', `Bearer ${token()}`).send({ note: '今天讀了半小時書' })],
    ['PUT /:id/checkins/:checkInId', () => request(app).put('/api/v1/practices/123/checkins/5').set('Authorization', `Bearer ${token()}`).send({ note: '改一下' })],
    ['DELETE /:id/checkins/:checkInId', () => request(app).delete('/api/v1/practices/123/checkins/5').set('Authorization', `Bearer ${token()}`)],
    ['PUT /:id', () => request(app).put('/api/v1/practices/123').set('Authorization', `Bearer ${token()}`).send({ title: '新標題' })],
  ];

  it.each(cases)('%s with numeric id returns 400 without Prisma details', async (_label, send) => {
    const response = await send();

    expect(response.status).toBe(400);
    expect(response.body.success).toBe(false);
    expect(response.body.error.message).toMatch(/Practice ID|驗證失敗/);
    expectNoInternalDetails(response.text);
  });

  it('GET /:id/checkins with numeric id returns 400 without Prisma details', async () => {
    const response = await request(app).get('/api/v1/practices/123/checkins');

    expect(response.status).toBe(400);
    expectNoInternalDetails(response.text);
  });
});
