import '../config/openapi-registry';
import express from 'express';
import * as jwt from 'jsonwebtoken';
import request from 'supertest';
import { prismaMock } from '../../tests/utils/prisma-mock';

jest.mock('../services/database/prisma.service', () => ({ prisma: prismaMock }));
jest.mock('../services/auth/session-validity.service', () => ({ assertSessionActive: async (): Promise<void> => undefined }));

import { globalErrorHandler } from '../middleware/error.middleware';
import aiGenerationRoutes, { createInternalAiGenerationRouter } from '../routes/ai-generation.routes';

const KEY = 'k'.repeat(48);
const SESSION = '550e8400-e29b-41d4-a716-446655440000';
const PRACTICE = '123e4567-e89b-12d3-a456-426614174000';

/** 依 env 建出掛好兩支路由的 app */
function buildApp(env: NodeJS.ProcessEnv): express.Express {
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/internal/ai-generations', createInternalAiGenerationRouter(env));
  app.use('/api/v1/ai-generations', aiGenerationRoutes);
  app.use(globalErrorHandler);
  return app;
}

const app = buildApp({ INTERNAL_API_KEY: KEY });

/** worker 實際送出的 generate payload（daodao-worker src/routes/action-maker.ts） */
const generatePayload = {
  feature: 'action-maker',
  action_type: 'generate',
  session_id: SESSION,
  ip_hash: '0123456789abcdef',
  input: { category: 'interest', topic: '學吉他', tags: ['音樂'], locale: 'zh-TW' },
  output: { actions: [{ id: 'interest-beginner-001', level: 'beginner' }, { id: 'interest-intermediate-001', level: 'intermediate' }] },
  model: '@cf/zai-org/glm-4.7-flash',
  latency_ms: 1234,
  status: 'success'
};

const login = (id: number, extra: Record<string, unknown> = {}): string =>
  `Bearer ${jwt.sign({ id, ...extra }, process.env.JWT_SECRET ?? '')}`;

describe('POST /api/internal/ai-generations', () => {
  const post = (target = app) => request(target).post('/api/internal/ai-generations');

  it('INTERNAL_API_KEY 未設定時回 503 且不寫入', async () => {
    const res = await post(buildApp({})).set('X-Internal-API-Key', KEY).send(generatePayload);
    expect(res.status).toBe(503);
    expect(prismaMock.ai_generations.create).not.toHaveBeenCalled();
  });

  it('INTERNAL_API_KEY 過短時視為未設定（503）', async () => {
    const res = await post(buildApp({ INTERNAL_API_KEY: 'short' })).set('X-Internal-API-Key', 'short').send(generatePayload);
    expect(res.status).toBe(503);
    expect(prismaMock.ai_generations.create).not.toHaveBeenCalled();
  });

  it('缺少金鑰回 401 且不寫入', async () => {
    const res = await post().send(generatePayload);
    expect(res.status).toBe(401);
    expect(prismaMock.ai_generations.create).not.toHaveBeenCalled();
  });

  it('金鑰錯誤（含只差一字）回 401 且不寫入', async () => {
    for (const wrong of ['wrong', `${KEY.slice(0, -1)}x`, `${KEY}x`]) {
      const res = await post().set('X-Internal-API-Key', wrong).send(generatePayload);
      expect(res.status).toBe(401);
    }
    expect(prismaMock.ai_generations.create).not.toHaveBeenCalled();
  });

  it('金鑰錯誤時即使 payload 格式錯也先回 401，不透露驗證細節', async () => {
    const res = await post().set('X-Internal-API-Key', 'wrong').send({ nonsense: true });
    expect(res.status).toBe(401);
  });

  it('正確金鑰寫入一筆，只留白名單 input 並拆出結構化欄位', async () => {
    prismaMock.ai_generations.create.mockResolvedValue({ id: 42 } as never);
    const res = await post().set('X-Internal-API-Key', KEY)
      .send({ ...generatePayload, input: { ...generatePayload.input, nickname: '小明', email: 'a@example.com' } });

    expect(res.status).toBe(201);
    expect(res.body.data).toEqual({ id: 42 });
    expect(prismaMock.ai_generations.create).toHaveBeenCalledTimes(1);
    const { data } = prismaMock.ai_generations.create.mock.calls[0][0];
    expect(data).toMatchObject({
      feature: 'action-maker',
      action_type: 'generate',
      session_id: SESSION,
      ip_hash: '0123456789abcdef',
      status: 'success',
      input: { category: 'interest', topic: '學吉他', tags: ['音樂'], locale: 'zh-TW' },
      attributes: { category: 'interest', locale: 'zh-TW', tag_count: 1, output_count: 2 }
    });
    expect(Object.keys(data.input as object)).not.toContain('nickname');
    expect(JSON.stringify(data)).not.toContain('a@example.com');
  });

  it('refine 的結構化欄位含 level 與是否有自行描述', async () => {
    prismaMock.ai_generations.create.mockResolvedValue({ id: 43 } as never);
    const res = await post().set('X-Internal-API-Key', KEY).send({
      feature: 'action-maker', action_type: 'refine', session_id: SESSION, ip_hash: '0123456789abcdef',
      input: { category: 'interest', topic: '學吉他', level: 'beginner', title: '練吉他', description: '每天練一下' },
      output: { action: { id: 'custom-refined', level: 'beginner' } }, model: 'm', latency_ms: 10, status: 'success'
    });
    expect(res.status).toBe(201);
    expect(prismaMock.ai_generations.create.mock.calls[0][0].data.attributes)
      .toEqual({ category: 'interest', level: 'beginner', has_description: true });
  });

  it('失敗紀錄的錯誤字串會截短', async () => {
    prismaMock.ai_generations.create.mockResolvedValue({ id: 44 } as never);
    const res = await post().set('X-Internal-API-Key', KEY)
      .send({ ...generatePayload, status: 'error', output: { error: 'E'.repeat(5000) } });
    expect(res.status).toBe(201);
    const output = prismaMock.ai_generations.create.mock.calls[0][0].data.output as { error: string };
    expect(output.error).toHaveLength(500);
  });

  it.each([
    ['不在白名單的 feature', { ...generatePayload, feature: 'checkin-encouragement' }],
    ['不在白名單的 action_type', { ...generatePayload, action_type: 'delete' }],
    ['IP 原文而非 hash', { ...generatePayload, ip_hash: '203.0.113.7' }],
    ['未知 status', { ...generatePayload, status: 'pending' }],
    ['缺 input', { ...generatePayload, input: undefined }],
    ['input 超過 8KB', { ...generatePayload, input: { topic: 'x'.repeat(9 * 1024) } }],
    ['output 超過 32KB', { ...generatePayload, output: { actions: ['y'.repeat(33 * 1024)] } }],
    ['session_id 太短（可猜）', { ...generatePayload, session_id: 'abc' }]
  ])('%s 回 400 且不寫入', async (_label, body) => {
    const res = await post().set('X-Internal-API-Key', KEY).send(body);
    expect(res.status).toBe(400);
    expect(prismaMock.ai_generations.create).not.toHaveBeenCalled();
  });
});

describe('PATCH /api/v1/ai-generations/:sessionId', () => {
  const interaction = {
    user_interaction: {
      selected_action_id: 'interest-intermediate-001',
      selected_level: 'intermediate',
      used_refine: false,
      created_practice_id: PRACTICE,
      completed_flow: true
    }
  };
  const patch = (auth?: string, session = SESSION) => {
    const req = request(app).patch(`/api/v1/ai-generations/${session}`);
    return auth ? req.set('Authorization', auth) : req;
  };

  it('未登入回 401 且不更新', async () => {
    const res = await patch().send(interaction);
    expect(res.status).toBe(401);
    expect(prismaMock.ai_generations.updateMany).not.toHaveBeenCalled();
  });

  it('臨時帳號回 403 且不更新', async () => {
    const res = await patch(login(7, { isTemp: true })).send(interaction);
    expect(res.status).toBe(403);
    expect(prismaMock.ai_generations.updateMany).not.toHaveBeenCalled();
  });

  it('不存在或屬於他人的 session 回 404 且不更新', async () => {
    prismaMock.ai_generations.findMany.mockResolvedValue([]);
    const res = await patch(login(7)).send(interaction);
    expect(res.status).toBe(404);
    expect(prismaMock.ai_generations.findMany.mock.calls[0][0]?.where)
      .toEqual({ session_id: SESSION, OR: [{ user_id: null }, { user_id: 7 }] });
    expect(prismaMock.ai_generations.updateMany).not.toHaveBeenCalled();
  });

  it('只更新 user_interaction 與綁定本人，回應只含更新筆數', async () => {
    prismaMock.ai_generations.findMany.mockResolvedValue([
      { id: 1, output: generatePayload.output },
      { id: 2, output: { action: { id: 'custom-refined' } } }
    ] as never);
    prismaMock.practices.findFirst.mockResolvedValue({ id: 99 } as never);
    prismaMock.ai_generations.updateMany.mockResolvedValue({ count: 2 });

    const res = await patch(login(7)).send(interaction);

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ updated_count: 2 });
    expect(prismaMock.practices.findFirst.mock.calls[0][0]?.where).toEqual({ external_id: PRACTICE, user_id: 7 });
    const update = prismaMock.ai_generations.updateMany.mock.calls[0][0];
    expect(Object.keys(update.data).sort()).toEqual(['user_id', 'user_interaction']);
    expect(update.data).toEqual({
      user_id: 7,
      user_interaction: { ...interaction.user_interaction, selected_position: 2 }
    });
    expect(update.where).toEqual({ session_id: SESSION, OR: [{ user_id: null }, { user_id: 7 }], id: { in: [1, 2] } });
  });

  it('回報別人的實踐 id 回 400 且不更新', async () => {
    prismaMock.ai_generations.findMany.mockResolvedValue([{ id: 1, output: null }] as never);
    prismaMock.practices.findFirst.mockResolvedValue(null);
    const res = await patch(login(7)).send(interaction);
    expect(res.status).toBe(400);
    expect(prismaMock.ai_generations.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ['夾帶 user_interaction 以外的欄位', { ...interaction, user_id: 1 }],
    ['user_interaction 夾帶未定義的 key', { user_interaction: { ...interaction.user_interaction, input: { topic: 'x' } } }],
    ['created_practice_id 不是 UUID', { user_interaction: { created_practice_id: '12345' } }]
  ])('%s 回 400 且不更新', async (_label, body) => {
    const res = await patch(login(7)).send(body);
    expect(res.status).toBe(400);
    expect(prismaMock.ai_generations.updateMany).not.toHaveBeenCalled();
  });

  it('session id 格式不對回 400', async () => {
    const res = await patch(login(7), 'short').send(interaction);
    expect(res.status).toBe(400);
  });
});
