import { z } from 'zod';
import '../config/openapi-registry';
import {
  AI_GENERATION_INPUT_MAX_BYTES,
  AI_GENERATION_OUTPUT_MAX_BYTES,
  AI_GENERATION_STATUS
} from '../constants/ai-generation';
import { AI_GENERATION_FEATURE_KEYS, getAiGenerationAction } from '../services/ai-generation-features';

/** JSON 序列化後的 UTF-8 位元組數 */
const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');

const jsonObjectSchema = (maxBytes: number, label: string) =>
  z.record(z.string(), z.unknown()).refine(value => jsonBytes(value) <= maxBytes, `${label} 超過 ${maxBytes} bytes 上限`);

/** 流程識別碼：worker 產生的 UUID 或前端傳入的同格式字串，不可猜才能當作回報互動的憑據之一 */
export const aiGenerationSessionIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/, 'session_id 格式不正確')
  .openapi({ description: '流程識別碼（16–64 個英數字、底線或連字號）', example: '550e8400-e29b-41d4-a716-446655440000' });

export const createAiGenerationSchema = z.object({
  feature: z.string().openapi({ description: `功能代碼（白名單：${AI_GENERATION_FEATURE_KEYS.join('、')}）`, example: 'action-maker' }),
  action_type: z.string().max(50).openapi({ description: '功能內的動作', example: 'generate' }),
  session_id: aiGenerationSessionIdSchema.optional(),
  request_id: z.string().uuid().optional().openapi({ description: '對應 ai_query_logs.request_id（可省略）' }),
  trace_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional().openapi({ description: 'Langfuse trace id（可省略）' }),
  ip_hash: z.string().regex(/^[0-9a-f]{16}$/, 'ip_hash 必須是 16 碼小寫 hex').optional()
    .openapi({ description: '呼叫端 IP 的 SHA-256 前 8 bytes（不收 IP 原文）', example: '0123456789abcdef' }),
  input: jsonObjectSchema(AI_GENERATION_INPUT_MAX_BYTES, 'input').openapi({ description: 'AI 輸入（只保留功能白名單內的 key）' }),
  output: jsonObjectSchema(AI_GENERATION_OUTPUT_MAX_BYTES, 'output').optional().openapi({ description: 'AI 輸出；失敗時為錯誤摘要' }),
  model: z.string().min(1).max(100).optional().openapi({ description: '模型名稱', example: '@cf/zai-org/glm-4.7-flash' }),
  latency_ms: z.number().int().min(0).max(600_000).optional().openapi({ description: 'AI 呼叫延遲（毫秒）', example: 1234 }),
  status: z.enum([AI_GENERATION_STATUS.SUCCESS, AI_GENERATION_STATUS.ERROR, AI_GENERATION_STATUS.TIMEOUT])
    .default(AI_GENERATION_STATUS.SUCCESS).openapi({ description: '生成結果' })
}).superRefine((body, ctx) => {
  if (!getAiGenerationAction(body.feature, body.action_type)) {
    ctx.addIssue({ code: 'custom', path: ['action_type'], message: '不支援的 feature／action_type' });
  }
});

export type CreateAiGenerationInput = z.infer<typeof createAiGenerationSchema>;

export const aiGenerationSessionParamsSchema = z.object({ sessionId: aiGenerationSessionIdSchema });

/** 前端回報的使用者互動：固定 key，不收其他欄位 */
export const aiGenerationUserInteractionSchema = z.object({
  selected_action_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional()
    .openapi({ description: '採用的建議 id；自行修改後為 custom-refined', example: 'interest-beginner-001' }),
  selected_level: z.string().regex(/^[a-z_-]{1,20}$/).optional().openapi({ description: '採用建議的難度', example: 'beginner' }),
  used_refine: z.boolean().optional().openapi({ description: '是否用過 AI 修改（自行調整）', example: false }),
  created_practice_id: z.string().uuid().optional().openapi({ description: '建立的實踐外部 UUID（必須是本人的實踐）' }),
  completed_flow: z.boolean().optional().openapi({ description: '是否走完整個流程', example: true })
}).strict();

export const updateAiGenerationInteractionSchema = z.object({
  user_interaction: aiGenerationUserInteractionSchema
}).strict();

export type AiGenerationUserInteraction = z.infer<typeof aiGenerationUserInteractionSchema>;

export const aiGenerationCreatedResponseSchema = z.object({ id: z.number().int() });
export const aiGenerationInteractionResponseSchema = z.object({
  updated_count: z.number().int().openapi({ description: '這次更新的紀錄筆數', example: 2 })
});
