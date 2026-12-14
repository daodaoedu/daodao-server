import { z } from 'zod';
import '../config/openapi-registry';

export const COHORT_MESSAGE_BODY_MAX = 5000;

export const cohortParticipantParamsSchema = z.object({
  programId: z.coerce.number().int().positive(), cohortId: z.coerce.number().int().positive(),
  userId: z.coerce.number().int().positive().openapi({ description: '參與者 users.id' })
});
export const cohortParticipantPracticeParamsSchema = cohortParticipantParamsSchema.extend({
  practiceId: z.coerce.number().int().positive().openapi({ description: '該參與者在本場次的 practices.id' })
});

export const cohortParticipantCheckinsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20).openapi({ description: '每頁筆數（1～50）', example: 20 }),
  cursor: z.string().min(1).max(200).optional().openapi({ description: '上一頁回傳的 nextCursor（不透明字串）' })
});
export const cohortParticipantMessagesQuerySchema = z.object({
  practiceId: z.coerce.number().int().positive().openapi({ description: '只取此實踐的整合留言紀錄（必填，不同實踐互不混入）', example: 31 })
});

export const sendCohortMessageSchema = z.object({
  practiceId: z.number().int().positive().openapi({ description: '留言目標實踐（該參與者在本場次的實踐）', example: 31 }),
  checkinId: z.number().int().positive().optional().openapi({ description: '指定留言在此打卡；不帶則留言在實踐。打卡不屬於該實踐時回 404，不會降級成實踐留言', example: 9 }),
  replyToCommentId: z.number().int().positive().max(2147483647).optional().openapi({ description: '所選可見留言或回覆的 ID。回覆沿用該筆可見性並掛在原始留言下' }),
  replyToVisibility: z.enum(['public', 'private']).optional().openapi({ description: '畫面顯示的所選留言可見性，已變更時回 409' }),
  body: z.string().trim().min(1).max(COHORT_MESSAGE_BODY_MAX).openapi({ description: `留言內容（去除首尾空白後 1～${COHORT_MESSAGE_BODY_MAX} 字）`, example: '看到你這週又回來打卡了，真好。' }),
  submissionId: z.string().uuid().openapi({ description: '前端每次邏輯提交產生的 UUID；同一 submissionId 重送同內容回同一結果（200），內容不同回 409', example: '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b' })
});

// practice.externalId 不用 .uuid()：回應會經 .parse，既有資料若有非 RFC 版本位元的 UUID 會讓整個抽屜 500（daodao#524 spec audit U4）
export const cohortParticipantCheckinsResponseSchema = z.object({
  participant: z.object({ userId: z.number().int(), nickname: z.string().nullable(), avatar: z.string().nullable() }),
  practice: z.object({ id: z.number().int(), externalId: z.string().nullable().openapi({ description: '實踐公開識別碼（UUID），用於連到參與者打卡頁', format: 'uuid' }), title: z.string(), startDate: z.date().nullable(), endDate: z.date().nullable() }),
  total: z.number().int().nonnegative(),
  items: z.array(z.object({
    id: z.number().int(), checkinDate: z.date(), createdAt: z.date().nullable(),
    note: z.string().nullable(), mood: z.string().nullable(), imageUrls: z.array(z.string())
  })),
  nextCursor: z.string().nullable().openapi({ description: '下一頁游標；沒有更多時為 null' })
});

export const practiceCommentFeedItemSchema = z.object({
  id: z.string().openapi({ description: "整合紀錄識別：'c:<commentId>' 或 'm:<messageId>'", example: 'c:123' }),
  commentId: z.number().int().nullable(),
  messageId: z.number().int().nullable(),
  source: z.enum(['practice', 'checkin', 'lighthouse']).openapi({ description: '入口來源：實踐留言、打卡留言或由燈塔送出（與作者身分無關）' }),
  practiceId: z.number().int(),
  checkinId: z.number().int().nullable().openapi({ description: '打卡留言的目標打卡；實踐留言為 null' }),
  visibility: z.enum(['public', 'private']).nullable().openapi({ description: '留言可見性，無法判定時不得回覆' }),
  parentId: z.number().int().nullable().openapi({ description: '回覆的父留言 commentId' }),
  body: z.string(),
  senderUserId: z.number().int().nullable(),
  senderNickname: z.string().nullable(),
  sentAt: z.date().nullable().openapi({ description: '送出時間；缺資料時為 null（不捏造）' }),
  authorRole: z.enum(['coach', 'participant', 'unknown']).openapi({ description: '留言當時作者身分；舊資料未記錄為 unknown' }),
  targetAvailable: z.boolean().openapi({ description: '目標打卡已刪除時為 false（仍保留 checkinId）' })
});
export const cohortParticipantMessagesResponseSchema = z.object({
  participant: z.object({ userId: z.number().int(), nickname: z.string().nullable(), avatar: z.string().nullable() }),
  practiceId: z.number().int(),
  total: z.number().int().nonnegative(),
  items: z.array(practiceCommentFeedItemSchema)
});

export type SendCohortMessageInput = z.infer<typeof sendCohortMessageSchema>;
export type CohortParticipantCheckinsQuery = z.infer<typeof cohortParticipantCheckinsQuerySchema>;
