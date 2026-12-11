import { z } from 'zod';
import '../config/openapi-registry';

export const cohortFeedQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(100).optional().default(30), offset: z.coerce.number().int().nonnegative().optional().default(0) });
const calendarDate = z.iso.date().refine(value => !value.startsWith('0000-'), '日期年份必須大於零');
const fromDate = calendarDate.openapi({ description: '打卡起日（台灣日期，含當日）', example: '2026-11-01' });
const toDate = calendarDate.openapi({ description: '打卡迄日（台灣日期，含當日）', example: '2026-11-02' });
const snapshotToken = z.string().regex(/^[0-9a-f]{64}$/).openapi({
  description: '分頁快照識別碼。第二頁起沿用第一頁的值，來源變更時須重新查詢。',
  example: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
});
const coachFeedQueryFields = cohortFeedQuerySchema.extend({
  from: fromDate.optional(),
  to: toDate.optional(),
  snapshot: snapshotToken.optional(),
});

/** Validate the date range and require the initial page snapshot for continuation. */
const validateSnapshotQuery = ({ from, to, snapshot, offset }: z.infer<typeof coachFeedQueryFields>, ctx: z.RefinementCtx): void => {
  if ((from === undefined) !== (to === undefined) || (from && to && from > to)) {
    ctx.addIssue({ code: 'custom', path: ['to'], message: '請提供有效且依序排列的起訖日期' });
  }
  if ((snapshot && !from) || (from && offset > 0 && !snapshot)) {
    ctx.addIssue({ code: 'custom', path: ['snapshot'], message: '後續日期分頁必須使用第一次查詢回傳的快照' });
  }
};
export const cohortCoachFeedQuerySchema = coachFeedQueryFields.superRefine(validateSnapshotQuery);
export const cohortSnapshotFeedQuerySchema = coachFeedQueryFields
  .extend({ from: fromDate, to: toDate })
  .superRefine(validateSnapshotQuery);

/** Restrict delegated queries to one month inclusive and bound each revision scan. */
const LIGHTHOUSE_MCP_MAX_DAYS = 31;
export const lighthouseMcpFeedQuerySchema = coachFeedQueryFields.extend({
  from: fromDate.openapi({ description: '打卡起日（含當日），唯讀查詢最長 31 天。' }),
  to: toDate.openapi({ description: '打卡迄日（含當日），唯讀查詢最長 31 天。' }),
}).superRefine((input, ctx) => {
  validateSnapshotQuery(input, ctx);
  const duration = (Date.parse(input.to) - Date.parse(input.from)) / 86_400_000 + 1;
  if (duration > LIGHTHOUSE_MCP_MAX_DAYS) {
    ctx.addIssue({ code: 'custom', path: ['to'], message: '燈塔 MCP 日期範圍最多 31 天' });
  }
});

const commentPreviewUserSchema = z.object({
  id: z.string(),
  name: z.string(),
  photoUrl: z.string().nullable(),
  customId: z.string().nullable(),
});

const commentPreviewSchema = z.object({
  id: z.string(),
  content: z.string(),
  createdAt: z.string(),
  user: commentPreviewUserSchema.optional(),
});

const cohortFeedItemSchema = z.object({
  id: z.string(),
  checkinDate: z.string(),
  mood: z.string().nullable(),
  note: z.string().nullable(),
  tags: z.array(z.string()),
  imageUrls: z.array(z.string()),
  createdAt: z.string(),
  practice: z.object({ id: z.string(), title: z.string() }),
  user: z.object({
    id: z.string(),
    name: z.string(),
    photoUrl: z.string().nullable(),
    customId: z.string().nullable(),
  }).optional(),
  commentCount: z.number().int().nonnegative(),
  commentPreview: z.array(commentPreviewSchema),
});

export const cohortFeedResponseSchema = z.object({
  perspective: z.enum(['coach', 'learner']),
  items: z.array(cohortFeedItemSchema),
  total: z.number().int().nonnegative(),
  pendingResponseCount: z.number().int().nonnegative(),
});
export const cohortCoachFeedResponseSchema = cohortFeedResponseSchema.extend({ snapshot: snapshotToken.optional() });
export const cohortSnapshotFeedResponseSchema = cohortFeedResponseSchema.extend({ snapshot: snapshotToken });


export const lighthouseMcpFeedResponseSchema = z.object({
  perspective: z.literal('coach'),
  items: z.array(z.object({
    id: z.string(),
    checkinDate: z.string(),
    note: z.string(),
    practice: z.object({ title: z.string() }),
    user: z.object({ name: z.string() }).optional(),
    commentCount: z.number().int().nonnegative(),
  })),
  total: z.number().int().nonnegative(),
  snapshot: snapshotToken,
});
