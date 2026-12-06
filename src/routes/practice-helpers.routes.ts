/**
 * Practice 輔助功能路由
 * 處理鼓勵句和引導句相關的路由定義
 */

import { Router, RequestHandler } from 'express';
import { z } from 'zod';
import { registry } from '../config/openapi-registry';
import { practiceController } from '../controllers/practice.controller';
import { validate } from '../middleware/validation.middleware';
import {
  encouragementResponseSchema,
  tagPromptQuerySchema,
  tagPromptResponseSchema,
  practiceParamsSchema,
  patchReflectionSchema,
  patchNextIntentSchema,
  reflectionApiResponseSchema,
  nextIntentApiResponseSchema,
  patchSummarySettingsSchema,
  summarySettingsApiResponseSchema,
  summaryFirstViewApiResponseSchema,
  practiceSummaryApiResponseSchema
} from '../validators/practice.validators';
import { apiSuccessResponseSchema } from '../validators/api-response.validators';

const router = Router();

// ============================================================================
// OpenAPI 路由定義
// ============================================================================

/**
 * GET /api/v1/checkin-encouragements/random - 取得隨機鼓勵句
 */
registry.registerPath({
  method: 'get',
  path: '/api/v1/checkin-encouragements/random',
  tags: ['Practice Helpers'],
  summary: '取得隨機鼓勵句',
  description: '取得打卡時顯示的隨機鼓勵句',
  responses: {
    200: {
      description: '成功獲取鼓勵句',
      content: {
        'application/json': {
          schema: apiSuccessResponseSchema(encouragementResponseSchema)
        }
      }
    },
    500: { $ref: '#/components/responses/InternalServerError' }
  }
});

/**
 * GET /api/v1/tag-prompts - 取得引導句列表
 */
registry.registerPath({
  method: 'get',
  path: '/api/v1/tag-prompts',
  tags: ['Practice Helpers'],
  summary: '取得引導句列表',
  description: '取得標籤相關的引導句，用於打卡時顯示',
  request: {
    query: tagPromptQuerySchema
  },
  responses: {
    200: {
      description: '成功獲取引導句列表',
      content: {
        'application/json': {
          schema: apiSuccessResponseSchema(z.array(tagPromptResponseSchema))
        }
      }
    },
    500: { $ref: '#/components/responses/InternalServerError' }
  }
});

// ============================================================================
// 實踐總結頁 OpenAPI 定義（Express 路由在 practice.routes.ts；daodao#598）
// ============================================================================

const ownerOnlyErrors = {
  400: { $ref: '#/components/responses/BadRequestError' },
  401: { $ref: '#/components/responses/UnauthorizedError' },
  403: { $ref: '#/components/responses/ForbiddenError' },
  404: { $ref: '#/components/responses/NotFoundError' },
  500: { $ref: '#/components/responses/InternalServerError' }
} as const;

registry.registerPath({
  method: 'get',
  path: '/api/v1/practices/{id}/summary',
  tags: ['Practice Summary'],
  summary: '取得實踐總結頁資料',
  description: '本人（viewer=owner）取得完整打卡、統計與私人回顧；訪客（viewer=visitor）僅在實踐已結束且總結公開時可讀，'
    + '且已移除本人隱藏的照片與打卡文字、不含任何私人欄位。私人或未結束的總結對訪客回 404；'
    + '本人開啟尚未結束的實踐回 409（error.details.reason = PRACTICE_NOT_ENDED），前端應導回實踐詳情。',
  request: { params: practiceParamsSchema },
  responses: {
    200: { description: '成功取得總結', content: { 'application/json': { schema: practiceSummaryApiResponseSchema } } },
    404: { $ref: '#/components/responses/NotFoundError' },
    409: { description: '本人：實踐尚未結束（details.reason = PRACTICE_NOT_ENDED）' },
    500: { $ref: '#/components/responses/InternalServerError' }
  }
});

registry.registerPath({
  method: 'patch',
  path: '/api/v1/practices/{id}/summary-settings',
  tags: ['Practice Summary'],
  summary: '更新總結分享設定',
  description: '設定總結是否公開，以及訪客版要隱藏照片／打卡文字的打卡（整批取代）。僅本人、僅已結束實踐。',
  request: {
    params: practiceParamsSchema,
    body: { content: { 'application/json': { schema: patchSummarySettingsSchema } } }
  },
  responses: {
    200: { description: '更新後的設定', content: { 'application/json': { schema: summarySettingsApiResponseSchema } } },
    ...ownerOnlyErrors,
    409: { description: '實踐尚未結束（details.reason = PRACTICE_NOT_ENDED）' }
  },
  security: [{ bearerAuth: [] }]
});

registry.registerPath({
  method: 'post',
  path: '/api/v1/practices/{id}/summary/first-view',
  tags: ['Practice Summary'],
  summary: '記錄首次開啟總結',
  description: '本人第一次開啟已結束實踐的總結時回 shouldCelebrate=true，之後（含其他裝置）皆為 false。',
  request: { params: practiceParamsSchema },
  responses: {
    200: { description: '是否播放慶祝動畫', content: { 'application/json': { schema: summaryFirstViewApiResponseSchema } } },
    ...ownerOnlyErrors,
    409: { description: '實踐尚未結束（details.reason = PRACTICE_NOT_ENDED）' }
  },
  security: [{ bearerAuth: [] }]
});

registry.registerPath({
  method: 'patch',
  path: '/api/v1/practices/{id}/reflection',
  tags: ['Practice Summary'],
  summary: '更新「這次的收穫」',
  description: '僅實踐擁有者可寫入；內容只回傳給本人。',
  request: {
    params: practiceParamsSchema,
    body: { content: { 'application/json': { schema: patchReflectionSchema } } }
  },
  responses: {
    200: { description: '更新後的內容', content: { 'application/json': { schema: reflectionApiResponseSchema } } },
    ...ownerOnlyErrors
  },
  security: [{ bearerAuth: [] }]
});

registry.registerPath({
  method: 'patch',
  path: '/api/v1/practices/{id}/next-intent',
  tags: ['Practice Summary'],
  summary: '更新「接下來想嘗試」',
  description: '僅實踐擁有者可寫入；內容只回傳給本人。saveDraft=true 時會同時複製此實踐建立草稿。',
  request: {
    params: practiceParamsSchema,
    body: { content: { 'application/json': { schema: patchNextIntentSchema } } }
  },
  responses: {
    200: { description: '更新後的內容', content: { 'application/json': { schema: nextIntentApiResponseSchema } } },
    ...ownerOnlyErrors
  },
  security: [{ bearerAuth: [] }]
});

// ============================================================================
// Express 路由定義
// ============================================================================

/**
 * GET /checkin-encouragements/random
 * 取得隨機鼓勵句
 * 公開存取
 */
router.get('/checkin-encouragements/random',
  practiceController.getRandomEncouragement as RequestHandler);

/**
 * GET /tag-prompts
 * 取得引導句列表
 * 公開存取
 */
router.get('/tag-prompts',
  validate(tagPromptQuerySchema, 'query'),
  practiceController.getTagPrompts as RequestHandler);

export default router;
