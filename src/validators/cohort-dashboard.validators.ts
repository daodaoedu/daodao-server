import { z } from 'zod';
import '../config/openapi-registry';
/** 每週／期末快照的 metrics JSON 形狀（cohort_stat_snapshots.metrics），供排程與成果頁使用 */
export const cohortMetricsSchema = z.object({
  enrolled: z.number().int().nonnegative(), activated: z.number().int().nonnegative(), checkins: z.number().int().nonnegative(), active_members: z.number().int().nonnegative(),
  top_tags: z.array(z.object({ tag: z.string(), count: z.number().int().nonnegative() })), exited: z.number().int().nonnegative(),
  hour_histogram: z.record(z.string(), z.number().int().nonnegative()), daily_heatmap: z.record(z.string(), z.number().int().nonnegative()),
  blocker_moods: z.record(z.string(), z.number().int().nonnegative()), completed_members: z.number().int().nonnegative(), sustained_members: z.number().int().nonnegative()
});

const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期格式必須為 YYYY-MM-DD');
/** 模板分組鍵：`template:<templateId>`（同模板的實踐合併）或 `practice:<practiceId>`（無模板的實踐各自一組） */
export const practiceGroupKeySchema = z.string().regex(/^(template|practice):\d+$/, 'practiceGroup 格式必須為 template:<id> 或 practice:<id>');
const dateRangeQuery = {
  practiceGroup: practiceGroupKeySchema.optional().openapi({
    description: '只看這個模板分組（取代舊的 practiceTitle；daodao#576 FR-027）。值取自回應 practices[].key：`template:<templateId>` 或無模板實踐的 `practice:<practiceId>`；同名不同模板是不同組。不帶＝全部實踐',
    example: 'template:12'
  }),
  from: dateSchema.optional().openapi({ description: '手動篩選起日（含）。會與每個實踐自己的起訖取交集（不以場次起訖裁切）；不帶＝實踐預設區間的起日', example: '2026-10-26' }),
  to: dateSchema.optional().openapi({ description: '手動篩選迄日（含）。不帶＝實踐預設區間的迄日（已開始實踐為 min(今天, 結束日)）', example: '2026-11-26' })
};
export const cohortDashboardQuerySchema = z.object(dateRangeQuery).refine(value => !value.from || !value.to || value.from <= value.to, { message: '起始日不可晚於結束日', path: ['to'] });
export const PARTICIPANT_SORT_KEYS = ['nickname', 'firstCheckinDate', 'checkinCount', 'receivedCommentCount', 'publishedCommentCount', 'viewCount', 'reactionCount'] as const;
export const cohortParticipantsQuerySchema = z.object({
  ...dateRangeQuery,
  search: z.string().trim().max(100).optional().openapi({ description: '姓名或 email 模糊搜尋', example: '林' }),
  sort: z.enum(PARTICIPANT_SORT_KEYS).default('nickname').openapi({ description: '排序欄位。firstCheckinDate 取代舊的 startDate（語意為首次打卡日，不是實踐開始日）；receivedCommentCount 取代舊的 commentCount；null 一律排最後' }),
  order: z.enum(['asc', 'desc']).default('asc')
}).refine(value => !value.from || !value.to || value.from <= value.to, { message: '起始日不可晚於結束日', path: ['to'] });

const nonNegative = z.number().int().nonnegative();
/** 實際使用的統計區間（前端顯示要與查詢一致） */
export const statsRangeSchema = z.object({
  from: dateSchema, to: dateSchema,
  isDefault: z.boolean().openapi({ description: 'true＝沒有手動日期，使用實踐預設區間（FR-016）' }),
  notStarted: z.boolean().openapi({ description: 'true＝範圍內的實踐都尚未開始，from～to 為預定期間，畫面顯示「尚未開始」' }),
  timezone: z.string().openapi({ description: '判斷「今天」與留言送出日所用的組織時區（預設 Asia/Taipei）' })
}).openapi({ description: '實際使用的區間：打卡以「所屬實踐起訖 ∩ 本區間」計入；留言以實際送出日（組織時區）落在本區間計入。保證 from ≤ to' });

export const practiceGroupOptionSchema = z.object({
  key: practiceGroupKeySchema.openapi({ description: '分組鍵，傳回 practiceGroup 參數使用' }),
  templateId: z.number().int().nullable().openapi({ description: '模板 id；無模板實踐為 null' }),
  practiceId: z.number().int().nullable().openapi({ description: '無模板實踐的 practiceId；模板分組為 null' }),
  title: z.string().openapi({ description: '顯示名稱（模板標題，無模板時為實踐標題）；可能同名，不可當唯一鍵' }),
  startDate: dateSchema.nullable().openapi({ description: '組內實踐最早開始日（同名選項以期間辨識）' }),
  endDate: dateSchema.nullable().openapi({ description: '組內實踐最晚結束日' }),
  practiceCount: nonNegative.openapi({ description: '組內學員實踐數' })
});

export const cohortDashboardResponseSchema = z.object({
  computedAt: z.date(),
  range: statsRangeSchema,
  practiceGroup: practiceGroupKeySchema.nullable().openapi({ description: '目前套用的模板分組；null＝全部實踐（取代舊的 practiceTitle）' }),
  practices: z.array(practiceGroupOptionSchema).openapi({ description: '模板分組篩選選項（以 templateId 分組，無模板以 practiceId；取代舊的 {title,startDate,endDate}）' }),
  kpi: z.object({
    enrolled: nonNegative.openapi({ description: '已加入' }),
    activated: nonNegative.openapi({ description: '已開始：在所屬實踐期間內至少一則打卡的參與者數（不受日期篩選影響）' }),
    activeThisWeek: nonNegative.openapi({ description: '持續行動中（本週，實踐期間內的打卡）' })
  }),
  checkins: nonNegative.openapi({ description: '區間內打卡總數（逐筆依所屬實踐起訖 ∩ 區間）' }),
  practiceOverview: z.array(z.object({
    key: practiceGroupKeySchema, templateId: z.number().int().nullable(), practiceId: z.number().int().nullable(),
    title: z.string(), startDate: dateSchema.nullable(), endDate: dateSchema.nullable(),
    startedCount: nonNegative, checkinCount: nonNegative,
    avgCheckinPeople: z.number().nonnegative().openapi({ description: '有打卡的日子裡，平均每天打卡人數' }),
    avgCheckinLength: nonNegative.openapi({ description: '平均打卡字數' })
  })).openapi({ description: '實踐總覽表（每個模板分組一列，不受 practiceGroup 影響；日期改為 YYYY-MM-DD 字串）' }),
  heatmap: z.record(z.string(), nonNegative).openapi({ description: '每日打卡數，key 為 checkin_date（YYYY-MM-DD）' }),
  tagDistribution: z.array(z.object({ tag: z.string(), count: nonNegative })),
  moodDistribution: z.array(z.object({ mood: z.enum(['happy', 'good', 'neutral', 'bored', 'frustrated', 'give_up']), count: nonNegative })),
  trend: z.object({
    days: z.array(z.object({ date: dateSchema, count: nonNegative })).openapi({ description: '組織時區今天往前 14 天逐日打卡數（實踐期間內）' }),
    thisWeek: nonNegative, lastWeek: nonNegative, delta: z.number().int()
  }),
  hourHistogram: z.record(z.string(), nonNegative).openapi({ description: '24 小時制打卡時段（組織時區）' }),
  dataIssues: z.object({
    practicesWithoutValidPeriod: z.array(z.number().int()).openapi({ description: '缺開始／結束日或起訖顛倒的實踐 id；屬資料錯誤，不計入任何依期間的統計（不套用場次日期）' })
  })
});
export const cohortParticipantsResponseSchema = z.object({
  range: statsRangeSchema,
  total: nonNegative,
  items: z.array(z.object({
    userId: z.number().int(), nickname: z.string().nullable(), email: z.string().nullable().openapi({ description: '場次名單 email（後端不串加入日期文字）' }),
    practiceId: z.number().int(),
    practiceGroup: practiceGroupKeySchema.openapi({ description: '此實踐所屬模板分組鍵' }),
    practiceTitle: z.string(),
    firstCheckinDate: dateSchema.nullable().openapi({ description: '首次打卡日（取代舊 startDate）：該實踐完整歷史第一筆打卡的 checkin_date，不受日期篩選影響；未打卡為 null' }),
    checkinCount: nonNegative.openapi({ description: '區間內打卡數（所屬實踐起訖 ∩ 區間）' }),
    receivedCommentCount: nonNegative.openapi({ description: '收到留言（取代舊 commentCount）：此實踐下帶領人可見的實踐留言＋打卡留言＋回覆，含所有作者；依留言送出日套區間，送出時間未知者不計' }),
    publishedCommentCount: nonNegative.openapi({ description: '發表留言（以人計，同一人各列相同）：在本場次其他成員的實踐或打卡下發表的可見留言與回覆，不含自己實踐下的；依送出日套區間' }),
    viewCount: nonNegative,
    reactionCount: nonNegative.openapi({ description: '區間內打卡收到的迴響數' })
  }))
});
export type CohortDashboardQuery = z.infer<typeof cohortDashboardQuerySchema>;
export type CohortParticipantsQuery = z.infer<typeof cohortParticipantsQuerySchema>;
