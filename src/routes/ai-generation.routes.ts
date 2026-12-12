/**
 * AI 生成紀錄路由
 * - POST  /api/internal/ai-generations        worker 以 X-Internal-API-Key 寫入（server-to-server）
 * - PATCH /api/v1/ai-generations/:sessionId   登入使用者回報互動
 */

import { Router, type NextFunction, type Request, type Response } from 'express';
import { registry } from '../config/openapi-registry';
import { createInternalApiKeyVerifier } from '../config/internal-api.config';
import { createAiGeneration, updateAiGenerationInteraction } from '../controllers/ai-generation.controller';
import { authenticate, requireFormalUser } from '../middleware/auth';
import { ServiceUnavailableError, UnauthorizedError } from '../middleware/error.middleware';
import { validate } from '../middleware/validation.middleware';
import { apiSuccessResponseSchema } from '../validators/api-response.validators';
import {
  aiGenerationCreatedResponseSchema,
  aiGenerationInteractionResponseSchema,
  aiGenerationSessionParamsSchema,
  createAiGenerationSchema,
  updateAiGenerationInteractionSchema
} from '../validators/ai-generation.validators';

registry.registerPath({
  method: 'post',
  path: '/api/internal/ai-generations',
  tags: ['AI Generations'],
  'x-internal': true,
  summary: '寫入 AI 生成紀錄（worker 專用）',
  description: '以 X-Internal-API-Key 驗證；INTERNAL_API_KEY 未設定時回 503 且不寫入。',
  security: [],
  request: { body: { required: true, content: { 'application/json': { schema: createAiGenerationSchema } } } },
  responses: {
    201: { description: '已寫入', content: { 'application/json': { schema: apiSuccessResponseSchema(aiGenerationCreatedResponseSchema) } } },
    400: { $ref: '#/components/responses/BadRequestError' },
    401: { $ref: '#/components/responses/UnauthorizedError' },
    503: { description: '內部 API 金鑰未設定' }
  }
});

registry.registerPath({
  method: 'patch',
  path: '/api/v1/ai-generations/{sessionId}',
  tags: ['AI Generations'],
  summary: '回報 AI 生成後的使用者互動',
  description: '只更新 user_interaction，並把 user_id 綁定為登入者；只能更新尚未綁定或屬於本人的紀錄，他人或不存在的 session 回 404。',
  security: [{ bearerAuth: [] }],
  request: {
    params: aiGenerationSessionParamsSchema,
    body: { required: true, content: { 'application/json': { schema: updateAiGenerationInteractionSchema } } }
  },
  responses: {
    200: { description: '已更新', content: { 'application/json': { schema: apiSuccessResponseSchema(aiGenerationInteractionResponseSchema) } } },
    400: { $ref: '#/components/responses/BadRequestError' },
    401: { $ref: '#/components/responses/UnauthorizedError' },
    403: { $ref: '#/components/responses/ForbiddenError' },
    404: { $ref: '#/components/responses/NotFoundError' }
  }
});

/**
 * 建立內部 AI 生成紀錄路由；金鑰在建立時讀取，測試可注入 env。
 * @param env 環境變數
 */
export function createInternalAiGenerationRouter(env: NodeJS.ProcessEnv = process.env): Router {
  const verify = createInternalApiKeyVerifier(env);
  const router = Router();

  const requireInternalApiKey = (req: Request, _res: Response, next: NextFunction): void => {
    if (!verify) return next(new ServiceUnavailableError('內部 API 未設定'));
    if (!verify(req.get('x-internal-api-key'))) return next(new UnauthorizedError('內部 API 金鑰錯誤'));
    next();
  };

  router.post('/', requireInternalApiKey, validate(createAiGenerationSchema), createAiGeneration);
  return router;
}

const aiGenerationRoutes = Router();
aiGenerationRoutes.patch(
  '/:sessionId',
  authenticate,
  requireFormalUser,
  validate(aiGenerationSessionParamsSchema, 'params'),
  validate(updateAiGenerationInteractionSchema),
  updateAiGenerationInteraction
);

export default aiGenerationRoutes;
