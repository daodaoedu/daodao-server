/**
 * 通用 AI 生成紀錄（ai_generations）服務。
 * - recordGeneration：worker 經內部 API 寫入一筆生成紀錄（只保留白名單 input、拆出結構化 attributes）
 * - reportInteraction：登入使用者回報同一 session 的互動，只更新 user_interaction 並綁定 user_id
 */

import type { Prisma } from '../../generated/prisma';
import { AI_GENERATION_ERROR_MAX_CHARS, AI_GENERATION_STATUS } from '../constants/ai-generation';
import { BadRequestError, NotFoundError } from '../middleware/error.middleware';
import type { AiGenerationUserInteraction, CreateAiGenerationInput } from '../validators/ai-generation.validators';
import { getAiGenerationAction, pickInput } from './ai-generation-features';
import { prisma } from './database/prisma.service';

type JsonObject = Record<string, unknown>;

/**
 * 失敗紀錄的 output 只留截短後的錯誤字串。
 * @param status 生成結果
 * @param output worker 送來的 output
 */
function normalizeOutput(status: string, output: JsonObject | undefined): JsonObject | undefined {
  if (!output || status === AI_GENERATION_STATUS.SUCCESS) return output;
  const error = typeof output.error === 'string' ? output.error.slice(0, AI_GENERATION_ERROR_MAX_CHARS) : null;
  return { error };
}

/**
 * 寫入一筆 AI 生成紀錄。
 * @param body 已通過 createAiGenerationSchema 驗證的內容
 * @returns 新紀錄 id
 */
export async function recordGeneration(body: CreateAiGenerationInput): Promise<{ id: number }> {
  const action = getAiGenerationAction(body.feature, body.action_type);
  if (!action) throw new BadRequestError('不支援的 feature／action_type');

  const input = pickInput(body.input, action.inputKeys);
  const output = normalizeOutput(body.status, body.output);

  const created = await prisma.ai_generations.create({
    data: {
      feature: body.feature,
      action_type: body.action_type,
      session_id: body.session_id ?? null,
      request_id: body.request_id ?? null,
      trace_id: body.trace_id ?? null,
      ip_hash: body.ip_hash ?? null,
      status: body.status,
      attributes: action.attributes(input, output) as Prisma.InputJsonObject,
      input: input as Prisma.InputJsonObject,
      output: output === undefined ? undefined : (output as Prisma.InputJsonObject),
      model: body.model ?? null,
      latency_ms: body.latency_ms ?? null
    },
    select: { id: true }
  });
  return { id: created.id };
}

/**
 * 從同 session 的 generate 紀錄找出採用的是第幾個建議（1 起算）；自行修改或找不到時回 null。
 * @param rows 同 session 的紀錄
 * @param selectedActionId 採用的建議 id
 */
function selectedPosition(rows: Array<{ output: Prisma.JsonValue }>, selectedActionId: string | undefined): number | null {
  if (!selectedActionId) return null;
  for (const row of rows) {
    const output = row.output as JsonObject | null;
    const actions = Array.isArray(output?.actions) ? (output.actions as Array<JsonObject | null>) : [];
    const index = actions.findIndex(action => action?.id === selectedActionId);
    if (index >= 0) return index + 1;
  }
  return null;
}

/**
 * 登入使用者回報某 session 的互動結果。
 * 只會更新 user_id 為空或等於本人的紀錄；他人的或不存在的 session 一律回 404（不透露是否存在）。
 * @param sessionId 流程識別碼
 * @param userId 登入使用者 users.id
 * @param interaction 前端回報的互動（固定 key）
 * @returns 更新筆數
 */
export async function reportInteraction(
  sessionId: string,
  userId: number,
  interaction: AiGenerationUserInteraction
): Promise<{ updated_count: number }> {
  const ownable = { session_id: sessionId, OR: [{ user_id: null }, { user_id: userId }] };
  const rows = await prisma.ai_generations.findMany({
    where: ownable,
    select: { id: true, output: true }
  });
  if (rows.length === 0) throw new NotFoundError('找不到這個 session 的 AI 生成紀錄');

  if (interaction.created_practice_id) {
    const practice = await prisma.practices.findFirst({
      where: { external_id: interaction.created_practice_id, user_id: userId },
      select: { id: true }
    });
    if (!practice) throw new BadRequestError('created_practice_id 不是你的實踐');
  }

  const userInteraction: JsonObject = {
    ...interaction,
    selected_position: selectedPosition(rows, interaction.selected_action_id)
  };

  const result = await prisma.ai_generations.updateMany({
    where: { ...ownable, id: { in: rows.map(row => row.id) } },
    data: { user_interaction: userInteraction as Prisma.InputJsonObject, user_id: userId }
  });
  return { updated_count: result.count };
}
