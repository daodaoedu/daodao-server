import { z } from 'zod';
import { aiCredentialProviderSchema, aiCredentialStatusSchema } from './organization-ai-credential.validators';

export const OUTCOME_PHASES = ['not_started', 'in_progress', 'ended'] as const;
export const SUMMARY_SOURCES = ['platform_ai', 'own_ai', 'manual'] as const;
export const SUMMARY_MODES = ['platform', 'own'] as const;
export const SUMMARY_CONTENT_MAX = 5000;

export const outcomeSummaryVersionSchema = z.object({
  id: z.number().int(),
  version: z.number().int().positive(),
  source: z.enum(SUMMARY_SOURCES).openapi({ description: 'platform_ai（平台 AI）| own_ai（組織自帶 key）| manual（人工編輯）' }),
  content: z.string(),
  provider: z.string().nullable(),
  modelName: z.string().nullable(),
  generatedAt: z.date().nullable().openapi({ description: 'AI 產生時間；人工版本為 null' }),
  createdBy: z.object({ id: z.number().int(), nickname: z.string().nullable() }).nullable().openapi({ description: '觸發產生或編輯的人（FR-OUT-04 最後編輯者）' }),
  createdAt: z.date(),
  isCurrent: z.boolean()
});

const groupKeySchema = z.string().regex(/^(template|practice):\d+$/).openapi({ description: '模板分組鍵：`template:<templateId>` 或無模板實踐的 `practice:<practiceId>`（與儀表板 practiceGroup 相同）' });
const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const outcomePracticeSchema = z.object({
  key: groupKeySchema,
  templateId: z.number().int().nullable(),
  practiceId: z.number().int().nullable().openapi({ description: '無模板實踐的 id；模板分組為 null' }),
  title: z.string().openapi({ description: '顯示名稱；同名不同模板是不同列，不可當唯一鍵' }),
  startDate: daySchema.nullable().openapi({ description: '組內實踐最早開始日（辨識同名用）' }),
  endDate: daySchema.nullable().openapi({ description: '組內實踐最晚結束日' }),
  participants: z.number().int().nonnegative().openapi({ description: '有這個實踐的參與者數（含草稿）' }),
  started: z.number().int().nonnegative().openapi({ description: '已啟動（status ≠ draft）' }),
  completed: z.number().int().nonnegative().openapi({ description: 'status = completed' }),
  checkins: z.number().int().nonnegative().openapi({ description: '組內各實踐期間內的打卡數（不以場次起訖裁切）' }),
  comments: z.number().int().nonnegative().openapi({ description: '組內實踐收到的可見留言與回覆（實踐留言＋打卡留言，完整歷史）' })
});

export const outcomeParticipantSchema = z.object({
  userId: z.number().int(),
  nickname: z.string().nullable(),
  avatar: z.string().nullable(),
  practiceId: z.number().int(),
  practiceGroup: groupKeySchema,
  practiceTitle: z.string(),
  practiceStatus: z.string(),
  progressPercentage: z.number().min(0).openapi({ description: '實踐進度：與實踐詳情頁同一來源（practices.progress_percentage，NULL 時 20），不四捨五入、可超過 100（上限 999）；顯示端 Math.round、圖形封頂 100%。不是 checkinCount ÷ minimumTargetCount（daodao#576 FR-019，取代舊的整數值）', example: 66.67 }),
  checkinCount: z.number().int().nonnegative().openapi({ description: '已打卡次數：該實踐全部打卡筆數（與詳情頁 checkInCount 同計次，同日多筆各算一次）' }),
  minimumTargetCount: z.number().int().positive().openapi({ description: '最低目標次數：沿用共用最低目標算法 ceil(天數 / 7 × 每週最低頻率)，至少 1（取代舊 targetCount；舊 completedCount 移除）', example: 16 }),
  receivedCommentCount: z.number().int().nonnegative().openapi({ description: '收到留言（取代舊 responseCount）：此實踐下帶領人可見的實踐留言＋打卡留言＋回覆，含所有作者，完整歷史' }),
  publishedCommentCount: z.number().int().nonnegative().openapi({ description: '發表留言（以人計，同一人各實踐列相同）：在本場次其他成員的實踐或打卡下發表的可見留言與回覆，不含自己實踐下的' }),
  lastActivityAt: z.date().nullable().openapi({ description: '最後一次打卡或收到回應的時間' })
});

export const cohortOutcomeResponseSchema = z.object({
  cohortId: z.number().int(),
  cohort: z.object({ displayName: z.string(), programName: z.string(), startDate: z.date(), endDate: z.date() }),
  phase: z.enum(OUTCOME_PHASES).openapi({ description: 'not_started（尚未開始）| in_progress（進行中資料）| ended（最終成果）' }),
  finalizedAt: z.date().nullable().openapi({ description: '期末 final 快照時間；沒有代表尚未結算' }),
  overview: z.object({
    participants: z.number().int().nonnegative(),
    activatedPractices: z.number().int().nonnegative(),
    checkins: z.number().int().nonnegative().openapi({ description: '各實踐期間內的打卡總數（不以場次起訖裁切）' }),
    comments: z.number().int().nonnegative().openapi({ description: '場次留言總數：帶領人可見的實踐留言＋打卡留言＋回覆，按留言本體去重（不是收到＋發表相加）' })
  }),
  ai: z.object({
    platformAvailable: z.boolean().openapi({ description: '平台 AI 是否可用（AI_BACKEND_URL 已設定）' }),
    ownKey: z.object({ status: aiCredentialStatusSchema, provider: aiCredentialProviderSchema, keyLast4: z.string().nullable() }),
    platformDailyLimit: z.number().int().positive(),
    platformUsedToday: z.number().int().nonnegative()
  }),
  summary: z.object({ current: outcomeSummaryVersionSchema.nullable(), versions: z.array(outcomeSummaryVersionSchema) }),
  practiceOutcomes: z.array(outcomePracticeSchema),
  participantProgress: z.array(outcomeParticipantSchema),
  generatedAt: z.date()
});

export const generateOutcomeSummarySchema = z.object({
  mode: z.enum(SUMMARY_MODES).optional().default('platform').openapi({ description: 'platform（平台 AI）| own（組織自帶 AI API key）' })
});

export const editOutcomeSummarySchema = z.object({
  content: z.string().trim().min(1, '摘要不可空白').max(SUMMARY_CONTENT_MAX, `摘要最多 ${SUMMARY_CONTENT_MAX} 字`)
});

export const outcomeReportExportedSchema = z.object({
  filename: z.string().trim().max(200).optional().openapi({ description: '前端實際下載的檔名，例：場次名稱_成果報告_20260911.pdf' })
});

export const outcomeReportExportedResponseSchema = z.object({
  cohortId: z.number().int(),
  filename: z.string(),
  exportedAt: z.date()
});

export type CohortOutcomeResponse = z.infer<typeof cohortOutcomeResponseSchema>;
export type OutcomeSummaryVersion = z.infer<typeof outcomeSummaryVersionSchema>;
export type GenerateOutcomeSummaryInput = z.infer<typeof generateOutcomeSummarySchema>;
export type EditOutcomeSummaryInput = z.infer<typeof editOutcomeSummarySchema>;
export type OutcomePhase = (typeof OUTCOME_PHASES)[number];
