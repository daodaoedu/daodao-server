import { z } from 'zod';
import '../config/openapi-registry';

const focusEventSchema = z.object({
  kind: z.enum(['first_checkin', 'return_after_break', 'month_milestone']).openapi({ description: '近期進展事件：首次打卡、間隔 72 小時以上後再打卡、首次打卡滿 720 小時且 24 小時內有打卡' }),
  checkinId: z.number().int().openapi({ description: '觸發事件的打卡 id' }),
  occurredAt: z.date().openapi({ description: '觸發事件的打卡時間（created_at）' }),
  firstCheckinAt: z.date().openapi({ description: '該實踐首次打卡時間' })
});

export const cohortFocusItemSchema = z.object({
  userId: z.number().int(), nickname: z.string().nullable(), avatar: z.string().nullable(),
  practiceId: z.number().int().openapi({ description: '該參與者在本場次的實踐' }),
  practiceTitle: z.string(),
  templateId: z.number().int().nullable().openapi({ description: '實踐模板 id；自訂實踐為 null' }),
  reason: z.enum(['no_recent_checkin', 'recent_progress']).openapi({ description: 'no_recent_checkin＝最後打卡距今超過 72 小時；recent_progress＝有近期進展事件' }),
  lastCheckinAt: z.date().openapi({ description: '最後一筆打卡的建立時間' }),
  lastCheckinDate: z.date().openapi({ description: '最後一筆打卡的打卡日（checkin_date）' }),
  hoursSinceLastCheckin: z.number().int().nonnegative().openapi({ description: '評估時間距最後打卡的整小時數（無條件捨去）' }),
  events: z.array(focusEventSchema).openapi({ description: 'recent_progress 的事件；no_recent_checkin 時為空陣列' }),
  defaultCheckinId: z.number().int().nullable().openapi({ description: '預設留言目標打卡：最新事件，同時戳取 id 較大者；no_recent_checkin 為 null' }),
  commentCount: z.number().int().nonnegative().openapi({ description: '該參與者 × 該實踐全部可見留言數（與整合紀錄抽屜同一口徑）' })
});

export const cohortFocusResponseSchema = z.object({
  evaluatedAt: z.date().openapi({ description: '評估時間' }),
  timezone: z.string().openapi({ description: '判斷實踐期間所用的組織時區', example: 'Asia/Taipei' }),
  items: z.array(cohortFocusItemSchema)
});
