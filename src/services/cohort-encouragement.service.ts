import { ForbiddenError } from '../middleware/error.middleware';
import { AiBackendError, aiBackendClient, type AiBackendErrorCode } from './ai-backend.client';
import { commentService } from './comment.service';
import { prisma } from './database/prisma.service';
import { getRandomEncouragement } from './encouragement.service';
import { loggerService } from './logging/logger.service';

const assertCoachCheckinAccess = async (
  programId: number,
  cohortId: number,
  checkinId: number,
  actorId: number
): Promise<void> => {
  const checkin = await prisma.practice_checkins.findFirst({
    where: {
      id: checkinId,
      practices: {
        cohort_id: cohortId,
        deleted_at: null,
        cohorts: {
          id: cohortId,
          program_id: programId,
          program: {
            organization: {
              status: 'active',
              organization_members: { some: { user_id: actorId, role: 'owner' } }
            }
          }
        }
      }
    },
    select: { id: true }
  });
  if (!checkin) throw new ForbiddenError('無權限回應此期打卡');
};

const fetchCheckinContext = async (checkinId: number): Promise<{
  mood: string | null;
  note: string | null;
  practiceTitle: string;
  learnerNickname: string | null;
}> => {
  const checkin = await prisma.practice_checkins.findUnique({
    where: { id: checkinId },
    select: {
      mood: true,
      note: true,
      practices: {
        select: {
          title: true,
          users: { select: { nickname: true } }
        }
      }
    }
  });
  return {
    mood: checkin?.mood ?? null,
    note: checkin?.note ?? null,
    practiceTitle: checkin?.practices?.title ?? '',
    learnerNickname: checkin?.practices?.users?.nickname ?? null,
  };
};

/**
 * 等 ai-backend 產鼓勵草稿的上限。
 * 依據：2026-12-11 dev ai_query_logs（context=encouragement，llama-4-scout，n=9 筆 success）
 * p50 6.1 秒、p95 26.6 秒、最大 26.7 秒；正式站尚無 encouragement 呼叫紀錄，參考同模型族的
 * 正式站 insight（llama-3.3-70b，n=276）p95 19.9 秒、最大 27.6 秒。
 * 取最大值約 1.3 倍並含 server↔ai-backend 往返，定為 35 秒；仍低於 client 預設 60 秒，不無上限等待。
 */
export const ENCOURAGEMENT_AI_TIMEOUT_MS = 35_000;

export type EncouragementDraftSource = 'ai' | 'fallback';
type FallbackReason = 'not_configured' | 'timeout' | 'provider_error' | 'empty_draft';

type CheckinContext = Awaited<ReturnType<typeof fetchCheckinContext>>;

/** 走 ai-backend 產草稿；轉發使用者 JWT（ai-backend 沒 token 會 401）。失敗時回傳原因供 log */
const generateAiDraft = async (
  context: CheckinContext,
  userToken: string | null
): Promise<{ draft: string } | { reason: FallbackReason; code?: AiBackendErrorCode; status?: number | null }> => {
  if (!aiBackendClient.isConfigured()) return { reason: 'not_configured' };
  try {
    const data = await aiBackendClient.post<{ draft?: string }>('/api/v1/encouragement/generate', context, {
      userToken,
      timeoutMs: ENCOURAGEMENT_AI_TIMEOUT_MS
    });
    const text = data.draft?.trim();
    return text ? { draft: text } : { reason: 'empty_draft' };
  } catch (error) {
    if (error instanceof AiBackendError) {
      return { reason: error.code === 'timeout' ? 'timeout' : 'provider_error', code: error.code, status: error.status };
    }
    return { reason: 'provider_error' };
  }
};

const draft = async (
  programId: number,
  cohortId: number,
  checkinId: number,
  actorId: number,
  userToken: string | null = null
): Promise<{ checkinId: number; draft: string; source: EncouragementDraftSource }> => {
  await assertCoachCheckinAccess(programId, cohortId, checkinId, actorId);

  const context = await fetchCheckinContext(checkinId);
  const startedAt = Date.now();
  const result = await generateAiDraft(context, userToken);
  if ('draft' in result) return { checkinId, draft: result.draft, source: 'ai' };

  loggerService.warn('Encouragement draft fell back to phrase bank (fallback)', {
    checkinId,
    cohortId,
    reason: result.reason,
    code: result.code,
    status: result.status,
    elapsedMs: Date.now() - startedAt,
    timeoutMs: ENCOURAGEMENT_AI_TIMEOUT_MS
  });
  const encouragement = await getRandomEncouragement();
  return { checkinId, draft: encouragement.data.message, source: 'fallback' };
};

const submit = async (
  programId: number,
  cohortId: number,
  checkinId: number,
  actorId: number,
  content: string
): Promise<{ commentId: number; checkinId: number; content: string; userId: number }> => {
  await assertCoachCheckinAccess(programId, cohortId, checkinId, actorId);
  const result = await commentService.createComment({
    targetType: 'checkin',
    targetId: String(checkinId),
    content,
    visibility: 'private',
    userId: actorId
  });
  return { commentId: result.data.id, checkinId, content: result.data.content, userId: result.data.userId };
};

export const cohortEncouragementService = { draft, submit };
