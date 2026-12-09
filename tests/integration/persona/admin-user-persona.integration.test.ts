/**
 * Regression（daodaoedu/daodao-admin-ui#52）：後台看某位使用者的人物誌，
 * 要走 admin 專用端點 GET /api/v1/admin/users/:userId/persona（需管理員），
 * 不再借用一般使用者也能打的 /api/v1/persona/profile/:userId。
 *
 * 涵蓋：未登入 401、一般使用者 403（不查資料）、admin 取得他人人物誌 200、
 * 不存在／格式錯誤的 userId 404。
 */

import { prismaMock } from '@tests/utils/prisma-mock';
import { createAuthToken } from '@tests/utils/api-helpers';
import { getTestApp } from '@tests/utils/test-app';
import request from 'supertest';
import type { Application } from 'express';

jest.mock('@/services/database/prisma.service', () => ({
  prisma: prismaMock,
}));

jest.mock('@/services/logging/logger.service', () => ({
  loggerService: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

jest.mock('@/services/database/redis.service', () => {
  const redisMock = { set: jest.fn(), get: jest.fn(), del: jest.fn() };
  return { __esModule: true, default: redisMock, redis: redisMock };
});

const ADMIN_ID = 1;
const MEMBER_ID = 42;
const mockIsAdmin = jest.fn<Promise<boolean>, [number]>();
jest.mock('@/services/auth/permission.service', () => {
  const actual = jest.requireActual('@/services/auth/permission.service');
  return {
    ...actual,
    permissionService: Object.assign(Object.create(actual.permissionService), {
      isAdmin: (userId: number) => mockIsAdmin(userId),
    }),
  };
});

const TARGET_UUID = '550e8400-e29b-41d4-a716-446655440099';
const TARGET_ID = 99;
const UNKNOWN_UUID = '550e8400-e29b-41d4-a716-446655440000';
const url = (userId: string): string => `/api/v1/admin/users/${userId}/persona`;

const answeredRow = {
  id: 1,
  prompt: '你最喜歡哪種學習方式？',
  question_type: 'choice',
  options: ['看影片', '讀文章'],
  is_new_user_priority: true,
  answer_id: 10,
  selected_value: '看影片',
  text_answer: null,
  resonance_count: 2,
  answer_created_at: new Date('2026-01-01T00:00:00Z'),
  answer_updated_at: null,
};

let app: Application;

beforeAll(async () => {
  app = await getTestApp();
});

beforeEach(() => {
  jest.clearAllMocks();
  mockIsAdmin.mockReset().mockImplementation(async (id) => id === ADMIN_ID);
  prismaMock.users.findUnique.mockImplementation((async (args: { where: { external_id?: string } }) =>
    args.where.external_id === TARGET_UUID ? { id: TARGET_ID } : null) as never);
  prismaMock.$queryRaw.mockResolvedValue([answeredRow] as never);
});

const as = (id: number): string => `Bearer ${createAuthToken({ id, email: `user${id}@test.com` })}`;

describe('GET /api/v1/admin/users/:userId/persona', () => {
  it('未登入 → 401，不回人物誌', async () => {
    const res = await request(app).get(url(TARGET_UUID));
    expect(res.status).toBe(401);
    expect(res.body.data?.questions).toBeUndefined();
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
  });

  it('一般使用者看別人的人物誌 → 403，不回人物誌', async () => {
    const res = await request(app).get(url(TARGET_UUID)).set('Authorization', as(MEMBER_ID));
    expect(res.status).toBe(403);
    expect(res.body.data?.questions).toBeUndefined();
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
  });

  it('admin 看其他使用者 → 200，回傳該使用者已作答的人物誌（與後台既有畫面同形）', async () => {
    const res = await request(app).get(url(TARGET_UUID)).set('Authorization', as(ADMIN_ID));
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual({
      questions: [
        {
          id: 1,
          prompt: '你最喜歡哪種學習方式？',
          questionType: 'choice',
          options: ['看影片', '讀文章'],
          isNewUserPriority: true,
          isPlaceholder: false,
          answer: {
            id: 10,
            selectedValue: '看影片',
            textAnswer: null,
            resonanceCount: 2,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: null,
          },
        },
      ],
    });
    // 查的是目標使用者的答案，不是 admin 自己的
    const sql = prismaMock.$queryRaw.mock.calls[0][0] as unknown as { values: unknown[] };
    expect(sql.values).toContain(TARGET_ID);
    expect(sql.values).not.toContain(ADMIN_ID);
  });

  it('admin 查不存在的使用者 → 404', async () => {
    const res = await request(app).get(url(UNKNOWN_UUID)).set('Authorization', as(ADMIN_ID));
    expect(res.status).toBe(404);
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
  });

  it('admin 帶格式錯誤的 userId → 404', async () => {
    const res = await request(app).get(url('not-a-user')).set('Authorization', as(ADMIN_ID));
    expect(res.status).toBe(404);
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
  });
});
