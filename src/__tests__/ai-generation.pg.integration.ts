jest.mock('../services/auth/session-validity.service', () => ({ assertSessionActive: async (): Promise<void> => undefined }));
import '../config/openapi-registry';
import { randomUUID } from 'node:crypto';
import express from 'express';
import * as jwt from 'jsonwebtoken';
import request from 'supertest';
import { globalErrorHandler } from '../middleware/error.middleware';
import aiGenerationRoutes, { createInternalAiGenerationRouter } from '../routes/ai-generation.routes';
import { prisma } from '../services/database/prisma.service';

/**
 * ai_generations 端對端（真 PostgreSQL，schema 來自 .github/test-database.json 的 storage pin）。
 * Run only through `pnpm test:local -- --config jest.pg.config.js src/__tests__/ai-generation.pg.integration.ts`.
 */
describe('ai_generations 寫入與互動回報（PostgreSQL）', () => {
  const KEY = randomUUID() + randomUUID();
  const app = express();
  app.use(express.json());
  app.use('/api/internal/ai-generations', createInternalAiGenerationRouter({ INTERNAL_API_KEY: KEY }));
  app.use('/api/v1/ai-generations', aiGenerationRoutes);
  app.use(globalErrorHandler);

  const prefix = `aigen_${randomUUID()}`;
  let me: number, other: number, myPractice: string, otherPractice: string;
  const login = (id: number): string => `Bearer ${jwt.sign({ id }, process.env.JWT_SECRET ?? '')}`;

  /** 模擬 worker：一次 generate + 一次 refine，同一個 session */
  const workerFlow = async (session: string): Promise<void> => {
    const base = { feature: 'action-maker', session_id: session, ip_hash: '0123456789abcdef', model: 'm', latency_ms: 5, status: 'success' };
    const generate = await request(app).post('/api/internal/ai-generations').set('X-Internal-API-Key', KEY).send({
      ...base, action_type: 'generate',
      input: { category: 'interest', topic: '學吉他', tags: ['音樂'], locale: 'zh-TW', nickname: '不該存' },
      output: { actions: [{ id: 'interest-beginner-001' }, { id: 'interest-intermediate-001' }, { id: 'interest-advanced-001' }] }
    });
    expect(generate.status).toBe(201);
    const refine = await request(app).post('/api/internal/ai-generations').set('X-Internal-API-Key', KEY).send({
      ...base, action_type: 'refine',
      input: { category: 'interest', topic: '學吉他', level: 'beginner', title: '練吉他' },
      output: { action: { id: 'custom-refined' } }
    });
    expect(refine.status).toBe(201);
  };

  const rows = (session: string) => prisma.ai_generations.findMany({ where: { session_id: session }, orderBy: { id: 'asc' } });

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL ?? '');
    if (url.hostname !== '127.0.0.1' || url.pathname !== '/daodao_test') throw new Error('Only the disposable test:local PostgreSQL may run these tests');
    const role = await prisma.roles.findFirstOrThrow();
    const users = await Promise.all([0, 1].map(i => prisma.users.create({ data: { mongo_id: `${prefix}_${i}`, nickname: `${prefix}_${i}`, role_id: role.id, tag_list: [] } })));
    [me, other] = users.map(user => user.id);
    const practices = await Promise.all([me, other].map(userId => prisma.practices.create({ data: { user_id: userId, title: prefix.slice(0, 50) } })));
    [myPractice, otherPractice] = practices.map(practice => practice.external_id ?? '');
  });
  afterAll(async () => { await prisma.$disconnect(); });

  it('worker 金鑰錯誤時一筆都不寫', async () => {
    const session = randomUUID();
    const res = await request(app).post('/api/internal/ai-generations').set('X-Internal-API-Key', 'wrong')
      .send({ feature: 'action-maker', action_type: 'generate', session_id: session, input: { topic: 'x' } });
    expect(res.status).toBe(401);
    expect(await rows(session)).toHaveLength(0);
  });

  it('寫入時只留白名單 input、結構化欄位正確，回報互動只改 user_interaction 與 user_id', async () => {
    const session = randomUUID();
    await workerFlow(session);
    const before = await rows(session);
    expect(before).toHaveLength(2);
    expect(before[0].input).toEqual({ category: 'interest', topic: '學吉他', tags: ['音樂'], locale: 'zh-TW' });
    expect(before[0].attributes).toEqual({ category: 'interest', locale: 'zh-TW', tag_count: 1, output_count: 3 });
    expect(before[1].attributes).toEqual({ category: 'interest', level: 'beginner', has_description: false });

    const res = await request(app).patch(`/api/v1/ai-generations/${session}`).set('Authorization', login(me)).send({
      user_interaction: { selected_action_id: 'interest-intermediate-001', selected_level: 'intermediate', used_refine: false, created_practice_id: myPractice, completed_flow: true }
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ updated_count: 2 });

    const after = await rows(session);
    for (const [index, row] of after.entries()) {
      const { user_interaction: interaction, user_id: userId, updated_at: _u, ...rest } = row;
      const { user_interaction: _i, user_id: _b, updated_at: _v, ...unchanged } = before[index];
      expect(rest).toEqual(unchanged);
      expect(userId).toBe(me);
      expect(interaction).toEqual({
        selected_action_id: 'interest-intermediate-001', selected_level: 'intermediate', used_refine: false,
        created_practice_id: myPractice, completed_flow: true, selected_position: 2
      });
    }
  });

  it('別人已綁定的紀錄不可改（404），資料不變', async () => {
    const session = randomUUID();
    await workerFlow(session);
    const claim = await request(app).patch(`/api/v1/ai-generations/${session}`).set('Authorization', login(other))
      .send({ user_interaction: { completed_flow: true, created_practice_id: otherPractice } });
    expect(claim.status).toBe(200);
    const before = await rows(session);

    const res = await request(app).patch(`/api/v1/ai-generations/${session}`).set('Authorization', login(me))
      .send({ user_interaction: { completed_flow: false } });
    expect(res.status).toBe(404);
    expect(await rows(session)).toEqual(before);
  });

  it('回報別人的實踐 id 回 400，資料不變', async () => {
    const session = randomUUID();
    await workerFlow(session);
    const before = await rows(session);
    const res = await request(app).patch(`/api/v1/ai-generations/${session}`).set('Authorization', login(me))
      .send({ user_interaction: { created_practice_id: otherPractice } });
    expect(res.status).toBe(400);
    expect(await rows(session)).toEqual(before);
  });

  it('不存在的 session 回 404', async () => {
    const res = await request(app).patch(`/api/v1/ai-generations/${randomUUID()}`).set('Authorization', login(me))
      .send({ user_interaction: { completed_flow: true } });
    expect(res.status).toBe(404);
  });
});
