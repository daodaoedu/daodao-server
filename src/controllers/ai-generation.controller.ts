import type { Request, Response } from 'express';
import { asyncHandler, UnauthorizedError } from '../middleware/error.middleware';
import { recordGeneration, reportInteraction } from '../services/ai-generation.service';
import { createSuccessResponse } from '../utils/response-helper';
import type { AiGenerationUserInteraction, CreateAiGenerationInput } from '../validators/ai-generation.validators';

/**
 * POST /api/internal/ai-generations：worker 寫入生成紀錄（金鑰已由 route middleware 驗過）。
 */
export const createAiGeneration = asyncHandler(async (req: Request, res: Response) => {
  const result = await recordGeneration(req.body as CreateAiGenerationInput);
  res.status(201).json(createSuccessResponse(result));
});

/**
 * PATCH /api/v1/ai-generations/:sessionId：登入使用者回報互動；回應只含更新筆數。
 */
export const updateAiGenerationInteraction = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user) throw new UnauthorizedError();
  const { user_interaction: interaction } = req.body as { user_interaction: AiGenerationUserInteraction };
  const result = await reportInteraction(req.params.sessionId, req.user.id, interaction);
  res.json(createSuccessResponse(result));
});
