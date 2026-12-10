/**
 * Admin UI session 路由（daodao-admin-ui#18、#20）
 * 掛在 /api/v1/admin/session，必須在 adminRoutes 之前掛載；
 * CSRF guard（mountAdminCsrfGuard）對這兩個路徑只要求同源，不要求 token。
 */

import { Router } from 'express';
import { z } from 'zod';
import { registry } from '../config/openapi-registry';
import { adminSessionController } from '../controllers/admin-session.controller';
import { ADMIN_CSRF_COOKIE_NAME, ADMIN_SESSION_COOKIE_NAME } from '../utils/admin-session-cookie';

const router = Router();

const adminSessionResponseSchema = z.object({
  success: z.literal(true),
  data: z.object({ established: z.literal(true) }),
  timestamp: z.string()
}).openapi('AdminSessionResponse');

const adminSessionLogoutResponseSchema = z.object({
  success: z.literal(true),
  data: z.object({ message: z.string() }),
  timestamp: z.string()
}).openapi('AdminSessionLogoutResponse');

registry.registerPath({
  method: 'post',
  path: '/api/v1/admin/session',
  tags: ['Admin'],
  summary: '建立 admin UI session（httpOnly Cookie）',
  description:
    '以 f2e 登入 Cookie 或 Bearer token 換發 admin 專屬 session。' +
    `成功時設定 ${ADMIN_SESSION_COOKIE_NAME}（httpOnly、Secure、SameSite=Strict、host-only）與 ${ADMIN_CSRF_COOKIE_NAME}（可讀，供 X-CSRF-Token）。` +
    'Cookie 請求必須來自 admin 來源（Origin allowlist）。非管理員回 403。',
  responses: {
    200: { description: '已設定 admin session Cookie', content: { 'application/json': { schema: adminSessionResponseSchema } } },
    401: { $ref: '#/components/responses/UnauthorizedError' },
    403: { $ref: '#/components/responses/ForbiddenError' },
    500: { $ref: '#/components/responses/InternalServerError' }
  },
  security: [{ bearerAuth: [] }]
});

router.post('/', adminSessionController.createAdminSession);

registry.registerPath({
  method: 'post',
  path: '/api/v1/admin/session/logout',
  tags: ['Admin'],
  summary: '登出 admin UI session',
  description: '撤銷 admin session token 並清除 admin session／CSRF Cookie；不影響 f2e 登入（另呼叫 /api/v1/auth/logout）。',
  responses: {
    200: { description: '已清除 admin Cookie', content: { 'application/json': { schema: adminSessionLogoutResponseSchema } } },
    403: { $ref: '#/components/responses/ForbiddenError' },
    500: { $ref: '#/components/responses/InternalServerError' }
  }
});

router.post('/logout', adminSessionController.logoutAdminSession);

export default router;
