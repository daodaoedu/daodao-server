/**
 * Regression（daodaoedu/daodao-server#332）：公開的證書驗證端點不需登入，
 * 但不能用連號整數 id 查詢（可逐號列出所有持證者），也不能回傳內部 id。
 * 驗證改用發證時產生的不可猜 verify_code，回傳只留驗證所需欄位。
 */
import '../config/openapi-registry';
import express from 'express';
import request from 'supertest';
import { globalErrorHandler } from '../middleware/error.middleware';

const prismaMock = {
  $queryRaw: jest.fn(),
};

jest.mock('../services/database/prisma.service', () => ({ prisma: prismaMock }));

import router from '../routes/admin.routes';

const app = express();
app.use(express.json());
app.use('/api/v1/admin', router);
app.use(globalErrorHandler);

const VALID_CODE = 'f3a9c1d2e4b5a6978877665544332211';

/** 把 tagged template 的 SQL 片段與參數攤平，方便斷言查詢條件 */
const lastQuery = (): { sql: string; values: unknown[] } => {
  const { calls } = prismaMock.$queryRaw.mock;
  const call = calls[calls.length - 1] as [TemplateStringsArray, ...unknown[]];
  const [strings, ...values] = call;
  return { sql: strings.join('?'), values };
};

describe('GET /admin/learning/certificates/:code/verify (public)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('rejects a sequential numeric id without touching the database', async () => {
    await request(app).get('/api/v1/admin/learning/certificates/1/verify').expect(400);
    await request(app).get('/api/v1/admin/learning/certificates/12345/verify').expect(400);
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
  });

  it('looks the certificate up by verify_code and returns only verification fields', async () => {
    prismaMock.$queryRaw.mockResolvedValue([
      {
        id: 42,
        template_name: '自學入門',
        user_name: '小島',
        issued_at: new Date('2026-11-01T00:00:00.000Z'),
        status: 'valid',
      },
    ]);

    const res = await request(app)
      .get(`/api/v1/admin/learning/certificates/${VALID_CODE}/verify`)
      .expect(200);

    const { sql, values } = lastQuery();
    expect(sql).toMatch(/verify_code\s*=\s*\?/);
    expect(sql).not.toMatch(/c\.id\s*=\s*\?/);
    expect(values).toEqual([VALID_CODE]);

    expect(res.body.data).toEqual({
      valid: true,
      certificate: {
        templateName: '自學入門',
        holderName: '小島',
        issuedAt: '2026-11-01T00:00:00.000Z',
        status: 'valid',
      },
    });
    // Check identifier fields structurally: a public timestamp may legitimately contain 42.
    expect(Object.keys(res.body).sort()).toEqual(['data', 'success', 'timestamp']);
    expect(res.body).not.toHaveProperty('id');
    expect(res.body.data).not.toHaveProperty('id');
    expect(res.body.data.certificate).not.toHaveProperty('id');
  });

  it('reports a revoked certificate as not valid', async () => {
    prismaMock.$queryRaw.mockResolvedValue([
      {
        id: 7,
        template_name: '自學入門',
        user_name: '小島',
        issued_at: new Date('2026-11-01T00:00:00.000Z'),
        status: 'revoked',
      },
    ]);
    const res = await request(app)
      .get(`/api/v1/admin/learning/certificates/${VALID_CODE}/verify`)
      .expect(200);
    expect(res.body.data.valid).toBe(false);
    expect(res.body.data.certificate.status).toBe('revoked');
  });

  it('returns valid=false with no certificate for an unknown code', async () => {
    prismaMock.$queryRaw.mockResolvedValue([]);
    const res = await request(app)
      .get(`/api/v1/admin/learning/certificates/${VALID_CODE}/verify`)
      .expect(200);
    expect(res.body.data).toEqual({ valid: false, certificate: null });
  });

  it('still does not require login', async () => {
    prismaMock.$queryRaw.mockResolvedValue([]);
    await request(app).get(`/api/v1/admin/learning/certificates/${VALID_CODE}/verify`).expect(200);
  });
});
