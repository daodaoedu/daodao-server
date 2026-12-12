import { prismaMock } from '@tests/utils/prisma-mock';

jest.mock('@/services/database/prisma.service', () => ({ prisma: prismaMock }));

const getRandomEncouragement = jest.fn();
const createComment = jest.fn();

jest.mock('@/services/encouragement.service', () => ({
  getRandomEncouragement: (...args: unknown[]): unknown => getRandomEncouragement(...args)
}));
jest.mock('@/services/comment.service', () => ({
  commentService: { createComment: (...args: unknown[]): unknown => createComment(...args) }
}));
const loggerWarn = jest.fn();
jest.mock('@/services/logging/logger.service', () => ({
  loggerService: { warn: (...args: unknown[]): unknown => loggerWarn(...args), info: jest.fn(), error: jest.fn(), debug: jest.fn() }
}));

import { cohortEncouragementService, ENCOURAGEMENT_AI_TIMEOUT_MS } from '@/services/cohort-encouragement.service';
import { cohortEncouragementDraftResponseSchema } from '@/validators/cohort-encouragement.validators';

const FALLBACK_MESSAGE = '你今天跨出的這一步很珍貴！';
const originalFetch = global.fetch;
const originalAiUrl = process.env.AI_BACKEND_URL;

describe('cohortEncouragementService', () => {
  beforeEach(() => {
    prismaMock.practice_checkins.findFirst.mockResolvedValue({ id: 11 } as never);
    prismaMock.practice_checkins.findUnique.mockResolvedValue({
      mood: 'happy',
      note: '今天讀了半小時的書',
      practices: { title: '每天閱讀', users: { nickname: '小明' } }
    } as never);
    getRandomEncouragement.mockResolvedValue({
      success: true,
      data: { id: 3, message: FALLBACK_MESSAGE },
      timestamp: '2026-07-22T00:00:00.000Z'
    });
    loggerWarn.mockReset();
    delete process.env.AI_BACKEND_URL;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalAiUrl === undefined) delete process.env.AI_BACKEND_URL;
    else process.env.AI_BACKEND_URL = originalAiUrl;
  });

  describe('AI 草稿來源（source）', () => {
    beforeEach(() => {
      process.env.AI_BACKEND_URL = 'http://ai-backend.test';
    });

    it('AI 正常回覆時回傳 AI 草稿，source 為 ai', async () => {
      global.fetch = jest.fn().mockResolvedValue(
        new Response(JSON.stringify({ draft: '  看到你今天讀了半小時的書，很棒！  ' }), { status: 200 })
      ) as unknown as typeof fetch;

      await expect(cohortEncouragementService.draft(2, 8, 11, 42, 'jwt')).resolves.toEqual({
        checkinId: 11,
        draft: '看到你今天讀了半小時的書，很棒！',
        source: 'ai'
      });
      expect(getRandomEncouragement).not.toHaveBeenCalled();
    });

    it('AI 逾時時改用句庫，source 為 fallback，並記錄原因 timeout', async () => {
      global.fetch = jest.fn().mockRejectedValue(
        new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      ) as unknown as typeof fetch;

      await expect(cohortEncouragementService.draft(2, 8, 11, 42, 'jwt')).resolves.toEqual({
        checkinId: 11,
        draft: FALLBACK_MESSAGE,
        source: 'fallback'
      });
      expect(loggerWarn).toHaveBeenCalledWith(
        expect.stringContaining('fallback'),
        expect.objectContaining({ reason: 'timeout', checkinId: 11 })
      );
    });

    it('AI 服務回錯誤時改用句庫，source 為 fallback，並記錄原因 provider_error', async () => {
      global.fetch = jest.fn().mockResolvedValue(
        new Response(JSON.stringify({ detail: 'AI 沒有產生可用的鼓勵' }), { status: 502 })
      ) as unknown as typeof fetch;

      await expect(cohortEncouragementService.draft(2, 8, 11, 42, 'jwt')).resolves.toMatchObject({
        draft: FALLBACK_MESSAGE,
        source: 'fallback'
      });
      expect(loggerWarn).toHaveBeenCalledWith(
        expect.stringContaining('fallback'),
        expect.objectContaining({ reason: 'provider_error', status: 502 })
      );
    });

    it('AI 回空白草稿時改用句庫，source 為 fallback', async () => {
      global.fetch = jest.fn().mockResolvedValue(
        new Response(JSON.stringify({ draft: '   ' }), { status: 200 })
      ) as unknown as typeof fetch;

      await expect(cohortEncouragementService.draft(2, 8, 11, 42, 'jwt')).resolves.toMatchObject({
        draft: FALLBACK_MESSAGE,
        source: 'fallback'
      });
      expect(loggerWarn).toHaveBeenCalledWith(
        expect.stringContaining('fallback'),
        expect.objectContaining({ reason: 'empty_draft' })
      );
    });

    it('等待 AI 的上限涵蓋 dev 實測最慢 26.7 秒，但仍有上限（低於 ai-backend client 預設 60 秒）', () => {
      // 2026-12-11 dev 實測 encouragement 呼叫：p95 26.6 秒、最大 26.7 秒（ai_query_logs，n=9）
      expect(ENCOURAGEMENT_AI_TIMEOUT_MS).toBeGreaterThan(26_700);
      expect(ENCOURAGEMENT_AI_TIMEOUT_MS).toBeLessThan(60_000);
    });
  });

  describe('回應 schema', () => {
    it('保留既有 checkinId、draft 欄位並帶出 source', () => {
      expect(cohortEncouragementDraftResponseSchema.parse({ checkinId: 11, draft: '加油', source: 'ai' })).toEqual({
        checkinId: 11,
        draft: '加油',
        source: 'ai'
      });
      expect(cohortEncouragementDraftResponseSchema.parse({ checkinId: 11, draft: '加油', source: 'fallback' }))
        .toMatchObject({ checkinId: 11, draft: '加油' });
    });

    it('拒絕未知的 source 值', () => {
      expect(() => cohortEncouragementDraftResponseSchema.parse({ checkinId: 11, draft: '加油', source: 'other' })).toThrow();
    });
  });

  it('returns an editable draft from checkin_encouragements without creating a comment', async () => {
    await expect(cohortEncouragementService.draft(2, 8, 11, 42)).resolves.toEqual({
      checkinId: 11,
      draft: FALLBACK_MESSAGE,
      source: 'fallback'
    });
    expect(getRandomEncouragement).toHaveBeenCalledTimes(1);
    expect(createComment).not.toHaveBeenCalled();
    expect(prismaMock.practice_checkins.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: 11,
        practices: expect.objectContaining({
          cohort_id: 8,
          cohorts: expect.objectContaining({ id: 8, program_id: 2 })
        })
      })
    }));
  });

  it('creates the confirmed edited text as a private checkin comment owned by the coach', async () => {
    createComment.mockResolvedValue({
      success: true,
      data: { id: 91, userId: 42, content: '教練編輯後的鼓勵', targetType: 'checkin' },
      timestamp: '2026-07-22T00:00:00.000Z'
    });

    await expect(cohortEncouragementService.submit(2, 8, 11, 42, '教練編輯後的鼓勵')).resolves.toEqual({
      commentId: 91,
      checkinId: 11,
      content: '教練編輯後的鼓勵',
      userId: 42
    });
    expect(createComment).toHaveBeenCalledWith({
      targetType: 'checkin',
      targetId: '11',
      content: '教練編輯後的鼓勵',
      visibility: 'private',
      userId: 42
    });
  });

  it('rejects a swapped program/cohort/checkin chain before draft generation or submission', async () => {
    prismaMock.practice_checkins.findFirst.mockResolvedValue(null);

    await expect(cohortEncouragementService.draft(999, 8, 11, 42)).rejects.toMatchObject({ statusCode: 403 });
    expect(getRandomEncouragement).not.toHaveBeenCalled();
    expect(createComment).not.toHaveBeenCalled();
  });
});
