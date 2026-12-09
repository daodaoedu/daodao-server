/**
 * Admin UI session（daodao-admin-ui#18）
 *
 * POST /api/v1/admin/session
 *   以目前的登入憑證（OAuth 後的 f2e Cookie，或 localStorage 遺留的 Bearer）換發 admin 專屬 session：
 *   重新簽一個 JWT（角色／權限自 DB 重讀，非 admin 拒發），寫進 host-only、httpOnly、SameSite=Strict 的
 *   `__Host-daodao_admin_session`，同時寫 CSRF Cookie。JWT 不出現在回應本文。
 * POST /api/v1/admin/session/logout
 *   撤銷 admin session token 並清除兩個 admin Cookie；f2e 的登入另由 /auth/logout 處理。
 */

import type { Request, Response } from 'express';
import { asyncHandler, ForbiddenError, UnauthorizedError } from '../middleware/error.middleware';
import { verifyLoginToken } from '../services/auth/login-token.service';
import { authService } from '../services/auth/auth.service';
import { sessionValidityService } from '../services/auth/session-validity.service';
import { jwtService } from '../services/jwt.service';
import { loggerService } from '../services/logging/logger.service';
import { isAdminRoleName } from '../constants/roles';
import { getAuthToken } from '../utils/cookie-config';
import {
  clearAdminSessionCookies,
  getAdminSessionToken,
  setAdminSessionCookies
} from '../utils/admin-session-cookie';
import { createSuccessResponse } from '../utils/response-helper';

const bearerToken = (req: Request): string | undefined => {
  const header = req.headers.authorization;
  return header && header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() || undefined : undefined;
};

const namesOf = (rows: unknown): string[] =>
  Array.isArray(rows)
    ? rows
      .map(row => (row && typeof row === 'object' ? (row as { name?: unknown }).name : undefined))
      .filter((name): name is string => typeof name === 'string')
    : [];

export const createAdminSession = asyncHandler(async (req: Request, res: Response) => {
  // localStorage 遷移時明確帶 Bearer，以 Bearer 為準；否則用 Cookie（admin session → f2e）
  const token = bearerToken(req) ?? getAuthToken(req);
  if (!token) {
    throw new UnauthorizedError('缺少認證令牌');
  }

  const payload = await verifyLoginToken(token);
  if (payload.isTemp) {
    throw new ForbiddenError('臨時用戶無管理員權限');
  }

  const [rolesResponse, permissionsResponse] = await Promise.all([
    authService.getUserRoles(payload.id),
    authService.getUserPermissions(payload.id)
  ]);
  const roles = namesOf(rolesResponse?.data);
  const permissions = namesOf(permissionsResponse?.data);

  if (!roles.some(role => isAdminRoleName(role))) {
    loggerService.warn('Admin session denied: user is not admin', { event: 'admin_session_denied', userId: payload.id });
    throw new ForbiddenError('此帳號沒有管理員權限');
  }

  const sessionToken = jwtService.generateToken({
    id: payload.id,
    _id: payload._id,
    username: payload.username,
    isTemp: false,
    roles,
    permissions
  });

  // 換發時順手撤銷舊的 admin session token（重複建立不留下多個有效 admin token）
  const previous = getAdminSessionToken(req);
  if (previous && previous !== sessionToken) {
    await sessionValidityService.revokeToken(previous).catch(() => false);
  }

  setAdminSessionCookies(res, sessionToken);
  loggerService.info('Admin session established', {
    event: 'admin_session_established',
    userId: payload.id,
    source: bearerToken(req) ? 'bearer' : 'cookie'
  });

  res.json(createSuccessResponse({ established: true }));
});

export const logoutAdminSession = asyncHandler(async (req: Request, res: Response) => {
  const sessionToken = getAdminSessionToken(req);
  if (sessionToken) {
    const revoked = await sessionValidityService.revokeToken(sessionToken);
    if (!revoked) {
      loggerService.error('Admin logout could not revoke token', { event: 'admin_logout_revoke_failed' });
    }
  }

  clearAdminSessionCookies(res);
  res.json(createSuccessResponse({ message: '登出成功' }));
});

export const adminSessionController = {
  createAdminSession,
  logoutAdminSession
};

export default adminSessionController;
