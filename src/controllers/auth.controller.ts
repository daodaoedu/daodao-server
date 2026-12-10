/**
 * 認證控制器
 * 處理用戶認證相關的請求
 */

import { Request, Response } from 'express';
import { jwtService } from '../services/jwt.service';
import {
  buildEmailVerificationLink,
  generateEmailVerificationToken,
  verifyEmailVerificationToken
} from '../services/email-verification-token.service';
import { emailService } from '../services/email/email.service';
import { sendWelcomeEmailInBackground } from '../services/email/welcome-email.service';
import { authService } from '../services/auth/auth.service';
import { extendTempUserExpiry } from '../services/auth/temp-user-expiry.service';
import { personaService } from '../services/persona.service';
import { prisma } from '../services/database/prisma.service';
import { createSuccessResponse } from '../utils/response-helper';
import {
  BadRequestError,
  UnauthorizedError,
  NotFoundError
} from '../middleware/error.middleware';
import { asyncHandler } from '../middleware/error.middleware';
import {
  logoutResponseSchema,
  refreshTokenResponseSchema,
  getCurrentUserResponseSchema,
  verifyEmailResponseSchema,
  appleSignInResponseSchema
} from '../validators/auth.validators';
import { setAuthCookie, clearAuthCookie, getAuthToken, getAuthCookieName, clearQuizClaimCookie, QUIZ_CLAIM_COOKIE_NAME } from '../utils/cookie-config';
import { quizService } from '../services/quiz.service';
import {
  validateOAuthState,
  OAuthState
} from '../utils/oauth-state';
import { appleAuthService } from '../services/auth/apple-auth.service';
import { loggerService } from '../services/logging/logger.service';
import { isCustomScheme, buildRedirectUrl } from '../utils/redirect-validation';
import { oauthNonceService } from '../services/auth/oauth-nonce.service';
import { authCodeService } from '../services/auth/auth-code.service';
import { sessionValidityService } from '../services/auth/session-validity.service';
import { verifyLoginToken } from '../services/auth/login-token.service';
import { consumeRefreshToken, issueRefreshToken, revokeRefreshToken } from '../services/auth/refresh-token.service';
import * as jwt from 'jsonwebtoken';
import { extractDeviceInfo } from '../utils/device-info.utils';
import { isAdminRoleName } from '../constants/roles';

/**
 * 嘗試自動認領匿名測驗結果（從 quiz_claim cookie）。
 * 認領成功才清除 cookie；失敗時保留 cookie 讓下次請求可重試。
 */
async function tryAutoClaimQuiz(req: Request, res: Response, userId: number): Promise<void> {
  const claimToken = req.cookies?.[QUIZ_CLAIM_COOKIE_NAME] as string | undefined;
  if (!claimToken) return;

  try {
    const claimed = await quizService.claimByToken(userId, claimToken);
    if (claimed) {
      clearQuizClaimCookie(res);
      loggerService.info('Auto-claimed quiz result', { userId });
    }
  } catch (err) {
    loggerService.warn('Failed to auto-claim quiz result', {
      userId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

/**
 * 用戶登入
 * POST /api/auth/login
 * 注意：當前版本僅支援 OAuth 登入，密碼登入需要 schema 更新
 */
export const login = asyncHandler(async (_req: Request, _res: Response) => {
  // 目前 Prisma schema 不包含密碼字段，暫時只支援 OAuth
  // TODO: 更新 schema 以支援密碼認證
  throw new UnauthorizedError('請使用 Google 登入');
});

/**
 * 用戶註冊
 * POST /api/auth/register
 * 注意：當前版本暫不支援註冊，需要 schema 更新
 */
export const register = asyncHandler(async (_req: Request, _res: Response) => {
  // 目前 Prisma schema 不包含密碼字段，暫時禁用註冊功能
  // TODO: 更新 schema 以支援完整的用戶註冊
  throw new BadRequestError('註冊功能暫時不可用，請使用 Google 登入');
});

/**
 * Google OAuth 成功回調
 * GET /api/auth/google/callback
 * 設定 HTTP-only Cookie 並重定向到前端
 */
export const googleCallback = asyncHandler(async (req: Request, res: Response) => {
  const user = req.user as { googleID?: string; _id?: string; id?: number; external_id?: string; roleId?: number; name?: string; _isNewUser?: boolean };

  if (!user) {
    throw new UnauthorizedError('Google 認證失敗');
  }

  // 解析並驗證 state 參數
  const stateParam = req.query.state as string | undefined;
  const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';

  if (!stateParam) {
    loggerService.warn('OAuth callback - missing state parameter');
    res.redirect(`${frontendUrl}/auth/error?reason=missing_state`);
    return;
  }

  // 驗證 state 格式
  const validationResult = validateOAuthState(stateParam);
  if (!validationResult.valid || !validationResult.state) {
    const reason = validationResult.error === 'State has expired' ? 'state_expired' : 'invalid_state';
    loggerService.warn('OAuth callback - invalid state', { error: validationResult.error, reason });
    res.redirect(`${frontendUrl}/auth/error?reason=${reason}`);
    return;
  }

  const oauthState: OAuthState = validationResult.state;

  // 驗證 nonce（CSRF 保護）
  const nonceData = await oauthNonceService.verifyAndConsumeNonce(oauthState.nonce);
  if (!nonceData) {
    loggerService.warn('OAuth callback - nonce verification failed', {
      noncePrefix: oauthState.nonce.substring(0, 8)
    });
    res.redirect(`${frontendUrl}/auth/error?reason=invalid_nonce`);
    return;
  }

  // 參考 JavaScript 版本的邏輯
  const { id, external_id, name } = user;
  let _id: string | number = id || 0;
  let isUserExit = false;

  if (external_id) {
    _id = external_id;
    isUserExit = true;
  }

  const isTemp = !isUserExit;

  // 從 OAuth callback 取得 isNewUser 標記
  const isNewUser = user._isNewUser || false;

  // 獲取用戶角色和權限（如果是正式用戶）
  let userRoles: Array<{ name: string }> = [];
  let userPermissions: Array<{ name: string }> = [];

  if (!isTemp && id) {
    try {
      const rolesResponse = await authService.getUserRoles(id);
      if (rolesResponse.success) {
        userRoles = rolesResponse.data;
      }
    } catch (error) {
      loggerService.error('Failed to fetch user roles', {
        userId: id,
        error: error instanceof Error ? error.message : String(error)
      });
    }

    try {
      const permissionsResponse = await authService.getUserPermissions(id);
      if (permissionsResponse.success) {
        userPermissions = permissionsResponse.data;
      }
    } catch (error) {
      loggerService.error('Failed to fetch user permissions', {
        userId: id,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }

  const payload = {
    id: id || 0,
    _id: typeof _id === 'string' ? _id : undefined,
    username: name || '',
    isTemp,
    roles: userRoles.map(role => role.name),
    permissions: userPermissions.map(permission => permission.name)
  };

  const token = jwtService.generateToken(payload);

  // 設定 HTTP-only Cookie（Web 使用）
  setAuthCookie(res, token);

  // 更新登入記錄（非臨時用戶）
  if (!isTemp && id) {
    try {
      const deviceInfo = extractDeviceInfo(req);
      await authService.updateLastLogin(id, deviceInfo);
    } catch (error) {
      loggerService.error('Failed to update login history', {
        userId: id,
        error: error instanceof Error ? error.message : String(error)
      });
    }
    personaService.incrementSession(id).catch(() => undefined);

    await tryAutoClaimQuiz(req, res, id);
  }

  // 根據來源決定重定向目標
  let redirectTarget: string;

  if (isCustomScheme(oauthState.redirectUrl)) {
    // App 登入：使用 authorization code flow
    // 生成一次性授權碼，App 用 code 換取 token（避免 token 暴露在 URL）
    const authCode = authCodeService.generateAuthCode();
    await authCodeService.storeAuthCode(authCode, token, stateParam, isNewUser);

    redirectTarget = buildRedirectUrl(oauthState.redirectUrl, {
      code: authCode,
      state: stateParam
    });

    loggerService.debug('OAuth callback - app redirect with auth code', { isNewUser });
  } else if (oauthState.source === 'admin') {
    // Admin UI 登入：檢查是否有 admin 角色
    const adminFrontendUrl = process.env.ADMIN_FRONTEND_URL || 'http://localhost:3002';
    // roles.name 實際值是 Admin／SuperAdmin，與 PermissionService 共用同一個判斷
    const hasAdminRole = Array.isArray(payload.roles) && payload.roles.some(
      (role: string) => isAdminRoleName(role)
    );

    if (!hasAdminRole) {
      loggerService.warn('OAuth callback - non-admin user attempted admin login', { userId: id });
      redirectTarget = `${adminFrontendUrl}/admin/auth/error?reason=not_admin`;
    } else {
      redirectTarget = buildRedirectUrl(`${adminFrontendUrl}/admin/auth/callback`, {
        state: stateParam,
        redirect: nonceData.redirectUrl
      });
      loggerService.debug('OAuth callback - admin redirect', { userId: id });
    }
  } else {
    // Web 登入：重定向到前端 callback 頁面（token 已在 cookie 中）
    // 同時傳遞 state（完整資訊）和 redirect（明確最終 URL，免除前端解碼負擔）
    redirectTarget = buildRedirectUrl(`${frontendUrl}/auth/callback`, {
      state: stateParam,
      isNewUser: String(isNewUser),
      redirect: nonceData.redirectUrl
    });

    loggerService.debug('OAuth callback - web redirect', { isNewUser, redirectUrl: nonceData.redirectUrl });
  }

  const setCookieHeader = res.getHeader('Set-Cookie');
  loggerService.info('OAuth callback set auth cookie', {
    userAgent: req.get('User-Agent'),
    secChUa: req.get('Sec-CH-UA'),
    secChUaMobile: req.get('Sec-CH-UA-Mobile'),
    secChUaPlatform: req.get('Sec-CH-UA-Platform'),
    origin: req.get('Origin'),
    referer: req.get('Referer'),
    host: req.get('Host'),
    forwardedHost: req.get('X-Forwarded-Host'),
    forwardedProto: req.get('X-Forwarded-Proto'),
    ip: req.ip,
    frontendUrl,
    cookieDomain: process.env.COOKIE_DOMAIN,
    redirectTarget,
    setCookieHeaderCount: Array.isArray(setCookieHeader) ? setCookieHeader.length : setCookieHeader ? 1 : 0
  });

  res.redirect(redirectTarget);
});

/**
 * 登出
 * POST /api/auth/logout
 * 撤銷目前的 token 並清除認證 Cookie
 */
export const logout = asyncHandler(async (req: Request, res: Response) => {
  // 撤銷這次請求帶來的 token，之後同一個 token（Cookie 或 Bearer）都會被拒絕
  const token = getAuthToken(req);
  if (token) {
    const revoked = await sessionValidityService.revokeToken(token);
    if (!revoked) {
      loggerService.error('Logout could not revoke token', {
        event: 'auth_logout_revoke_failed'
      });
    }
  }

  // App 登出時一併作廢 refresh token，之後不能再換新 access token（daodao-server#338）
  const presentedRefreshToken = (req.body as { refreshToken?: unknown } | undefined)?.refreshToken;
  if (presentedRefreshToken !== undefined && !(await revokeRefreshToken(presentedRefreshToken))) {
    loggerService.error('Logout could not revoke refresh token', {
      event: 'auth_logout_refresh_revoke_failed'
    });
  }

  // 清除認證 Cookie
  clearAuthCookie(res);

  const response = createSuccessResponse({
    message: '登出成功'
  });

  // 驗證與回傳響應
  const validatedResponse = logoutResponseSchema.parse(response);
  res.json(validatedResponse);
});

/**
 * 簽發新的登入 token；角色與權限一律從 DB 重讀，不沿用舊 token 的 claims
 */
const issueAccessToken = async (subject: {
  id: number; _id?: string; username?: string; isTemp?: boolean;
}): Promise<string> => {
  let roles: string[] = [];
  let permissions: string[] = [];
  if (!subject.isTemp) {
    const [rolesResponse, permissionsResponse] = await Promise.all([
      authService.getUserRoles(subject.id),
      authService.getUserPermissions(subject.id)
    ]);
    roles = (rolesResponse.data ?? []).map((role: { name: string }) => role.name);
    permissions = (permissionsResponse.data ?? []).map((permission: { name: string }) => permission.name);
  } else {
    // 臨時帳號仍在使用（Web／App refresh、App 換 token）：到期時間延長為 30 天後（daodao-storage#103）
    await extendTempUserExpiry(subject.id);
  }

  return jwtService.generateToken({
    id: subject.id,
    _id: subject._id,
    username: subject.username,
    isTemp: subject.isTemp ?? false,
    roles,
    permissions,
    // 確保新 token 與原 token 不同
    refreshedAt: Date.now()
  });
};

/** access token 實際剩餘秒數（從 token 的 exp 計算，不寫死；daodao-server#416） */
const secondsUntilExpiry = (token: string): number => {
  const decoded = jwt.decode(token);
  const exp = typeof decoded === 'object' && decoded !== null ? decoded.exp : undefined;
  if (typeof exp !== 'number') {
    throw new Error('Issued access token has no exp claim');
  }
  return Math.max(exp - Math.floor(Date.now() / 1000), 0);
};

/** App 的 token 回應（/auth/token 與帶 refresh token 的 /auth/refresh 共用） */
interface TokenGrant {
  accessToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  refreshToken: string;
}

const buildTokenGrant = (accessToken: string, newRefreshToken: string): TokenGrant => ({
  accessToken,
  tokenType: 'Bearer',
  expiresIn: secondsUntilExpiry(accessToken),
  refreshToken: newRefreshToken
});

/**
 * 刷新 token
 * POST /api/auth/refresh
 * - Web：從 Cookie 或 Authorization header 取得登入 Token，回傳 { success, data: { token } }
 * - App：body 帶 refreshToken，回傳 { accessToken, tokenType, expiresIn, refreshToken }，refresh token 單次使用
 */
export const refreshToken = asyncHandler(async (req: Request, res: Response) => {
  // App：body 帶 refresh token（/auth/token 發的），換新 access token 並輪替 refresh token
  const bodyRefreshToken = (req.body as { refreshToken?: unknown } | undefined)?.refreshToken;
  if (bodyRefreshToken !== undefined) {
    const grant = await consumeRefreshToken(bodyRefreshToken, async subject =>
      buildTokenGrant(await issueAccessToken(subject), issueRefreshToken(subject)));
    res.json(grant);
    return;
  }

  // Web：從 Cookie 或 Authorization header 取得 token
  const currentToken = getAuthToken(req);

  if (!currentToken) {
    throw new UnauthorizedError('缺少認證令牌');
  }

  // 驗證簽章，並確認未登出撤銷、帳號仍啟用
  const decoded = await verifyLoginToken(currentToken);

  const newToken = await issueAccessToken(decoded);

  // 更新 Cookie
  setAuthCookie(res, newToken);

  const response = createSuccessResponse({ token: newToken });

  // 驗證與回傳響應
  const validatedResponse = refreshTokenResponseSchema.parse(response);
  res.json(validatedResponse);
});

/**
 * 獲取當前用戶資訊
 * GET /api/v1/auth/me
 * 支援從 Cookie 或 Authorization header 取得 Token
 */
export const getCurrentUser = asyncHandler(async (req: Request, res: Response) => {
  // 從 Cookie 或 Authorization header 取得 token
  const token = getAuthToken(req);

  if (!token) {
    loggerService.warn('Auth me missing token', {
      userAgent: req.get('User-Agent'),
      secChUa: req.get('Sec-CH-UA'),
      secChUaMobile: req.get('Sec-CH-UA-Mobile'),
      secChUaPlatform: req.get('Sec-CH-UA-Platform'),
      origin: req.get('Origin'),
      referer: req.get('Referer'),
      host: req.get('Host'),
      forwardedHost: req.get('X-Forwarded-Host'),
      forwardedProto: req.get('X-Forwarded-Proto'),
      ip: req.ip,
      cookieDomain: process.env.COOKIE_DOMAIN,
      cookieNames: Object.keys(req.cookies ?? {}),
      hasAuthTokenCookie: Boolean(req.cookies?.[getAuthCookieName()]),
      hasAuthorizationHeader: Boolean(req.get('Authorization')),
      secFetchSite: req.get('Sec-Fetch-Site'),
      secFetchMode: req.get('Sec-Fetch-Mode'),
      secFetchDest: req.get('Sec-Fetch-Dest')
    });

    throw new UnauthorizedError('缺少認證令牌');
  }
  
  // 驗證簽章，並確認未登出撤銷、帳號仍啟用
  const decoded = await verifyLoginToken(token);

  const userId = decoded.id;
  const isTemporary = decoded.isTemp || false;
  
  if (!userId) {
    throw new UnauthorizedError('未找到用戶資訊');
  }

  let user;
  let contact;

  // 獲取用戶角色和權限
  let userRoles: Array<{ name: string }> = [];
  let userPermissions: Array<{ name: string }> = [];

  if (isTemporary) {
    // 臨時用戶
    user = await prisma.temp_users.findUnique({
      where: { id: userId }
    });
    if (!user) {
      throw new NotFoundError('臨時用戶不存在');
    }
  } else {
    // 正式用戶
    const userResponse = await authService.findUserByExternalId(decoded._id || '');
    if (!userResponse.success || !userResponse.data) {
      throw new NotFoundError('用戶不存在');
    }
    user = userResponse.data;
    contact = user.contacts;
    
    // 獲取用戶角色和權限
    try {
      const rolesResponse = await authService.getUserRoles(user.id);
      const permissionsResponse = await authService.getUserPermissions(user.id);

      if (rolesResponse.success) {
        userRoles = rolesResponse.data;
      }
      if (permissionsResponse.success) {
        userPermissions = permissionsResponse.data;
      }
    } catch (error) {
      loggerService.error('Failed to fetch user roles/permissions', {
        userId: user.id,
        error: error instanceof Error ? error.message : String(error)
      });
      // 繼續執行，但不會有權限
    }
  }

  const response = createSuccessResponse({
    user: {
      id: isTemporary ? user.id.toString() : ((user as { external_id?: string }).external_id || ''),
      nickname: isTemporary ? undefined : (user as { nickname?: string }).nickname,
      email: contact?.email || (user as { email?: string }).email,
      name: (user as { name?: string; nickname?: string }).name || (user as { nickname?: string }).nickname,
      photo_url: (user as { photo_url?: string }).photo_url || contact?.photo_url || '',
      is_active: isTemporary ? true : ((user as { is_active?: boolean }).is_active || true),
      email_verified: isTemporary ? false : ((user as { verified?: boolean }).verified || false),
      email_verified_at: isTemporary ? null : ((user as { verified_at?: Date | null }).verified_at?.toISOString() || null),
      roles: userRoles.map(role => role.name),
      permissions: userPermissions.map(permission => permission.name)
    },
    isTemporary
  });

  // 驗證與回傳響應
  const validatedResponse = getCurrentUserResponseSchema.parse(response);
  res.json(validatedResponse);
});

/**
 * 請求密碼重設
 * POST /api/auth/forgot-password
 */
export const forgotPassword = asyncHandler(async (_req: Request, _res: Response) => {
  // 目前不支援密碼重設功能
  throw new BadRequestError('密碼重設功能暫時不可用');
});

/**
 * 確認密碼重設
 * POST /api/auth/reset-password
 */
export const resetPassword = asyncHandler(async (_req: Request, _res: Response) => {
  // 目前不支援密碼重設功能
  throw new BadRequestError('密碼重設功能暫時不可用');
});

/**
 * 驗證電子郵件
 * POST /api/auth/verify-email
 * 前端驗證頁從連結 fragment（#token=）讀出 token 後送來（daodao-server#205）。
 * token 已綁定用戶，不需要也不比對 email。
 * 回傳 data.status：verified（這次完成驗證）或 already_verified（之前已驗證，重開連結不算錯）
 */
export const verifyEmail = asyncHandler(async (req: Request, res: Response) => {
  const { token } = req.body;

  if (!token || typeof token !== 'string') {
    throw new BadRequestError('驗證令牌為必填欄位');
  }

  const respond = (status: 'verified' | 'already_verified'): void => {
    const response = createSuccessResponse({
      message: status === 'verified' ? '郵件驗證成功' : '郵件已驗證',
      status
    });
    res.json(verifyEmailResponseSchema.parse(response));
  };

  try {
    const cleanedToken = token.replace('Bearer', '').trim();

    const decoded = verifyEmailVerificationToken(cleanedToken);

    if (!decoded.ok) {
      throw new BadRequestError('無效的驗證令牌');
    }

    // 使用 external_id 查找用戶
    const userResponse = await authService.findUserByExternalId(decoded.externalId);

    if (!userResponse.success || !userResponse.data || userResponse.data.id !== decoded.userId) {
      throw new NotFoundError('用戶不存在');
    }

    const user = userResponse.data;

    // 檢查是否已驗證
    if (user.verified) {
      respond('already_verified');
      return;
    }

    // 更新用戶郵件驗證狀態
    const verifyResponse = await authService.verifyUserEmail(user.id);
    if (!verifyResponse.success) {
      throw new BadRequestError('郵件驗證失敗');
    }
    if (!verifyResponse.data?.success) {
      // 併發請求已先完成驗證（歡迎信由那一次負責）
      respond('already_verified');
      return;
    }
    loggerService.info('User email verification updated', { userId: user.id });

    // Email 驗證成功，寄歡迎信（註冊時 email 尚未驗證，延後到此刻）
    sendWelcomeEmailInBackground(user.id, 'verify-email');

    respond('verified');
  } catch (err) {
    loggerService.error('verifyEmail error', {
      error: err instanceof Error ? err.message : String(err)
    });
    throw err;
  }
});

/**
 * 驗證電子郵件（GET 版本，舊連結相容用）
 * GET /api/auth/verify-email?token=xxx
 * daodao-server#205 前寄出的驗證信連結會打到這裡；新信已改用前端頁 #token=。
 * 驗證 token 24 小時到期，部署滿 24 小時後已無有效的舊連結，可另行移除此端點。
 */
export const verifyEmailGet = asyncHandler(async (req: Request, res: Response) => {
  const { token } = req.query;
  const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';

  if (!token || typeof token !== 'string') {
    return res.redirect(`${frontendUrl}/auth/verify-email?status=error&message=missing_token`);
  }

  try {
    const cleanedToken = token.replace('Bearer', '').trim();

    const decoded = verifyEmailVerificationToken(cleanedToken);

    if (!decoded.ok) {
      return res.redirect(`${frontendUrl}/auth/verify-email?status=error&message=invalid_token`);
    }

    // 使用 external_id 查找用戶
    const userResponse = await authService.findUserByExternalId(decoded.externalId);

    if (!userResponse.success || !userResponse.data || userResponse.data.id !== decoded.userId) {
      return res.redirect(`${frontendUrl}/auth/verify-email?status=error&message=user_not_found`);
    }

    const user = userResponse.data;

    // 檢查是否已驗證
    if (user.verified) {
      return res.redirect(`${frontendUrl}/auth/verify-email?status=success&message=already_verified`);
    }

    // 更新用戶郵件驗證狀態
    const verifyResponse = await authService.verifyUserEmail(user.id);
    if (!verifyResponse.success) {
      return res.redirect(`${frontendUrl}/auth/verify-email?status=error&message=verification_failed`);
    }
    if (!verifyResponse.data?.success) {
      // 併發請求已先完成驗證（歡迎信由那一次負責）
      return res.redirect(`${frontendUrl}/auth/verify-email?status=success&message=already_verified`);
    }

    // Email 驗證成功，寄歡迎信
    sendWelcomeEmailInBackground(user.id, 'verify-email GET');

    return res.redirect(`${frontendUrl}/auth/verify-email?status=success&message=verified`);
  } catch (err) {
    loggerService.error('verifyEmailGet error', {
      error: err instanceof Error ? err.message : String(err)
    });
    return res.redirect(`${frontendUrl}/auth/verify-email?status=error&message=unknown_error`);
  }
});

/**
 * 重新發送驗證郵件
 * POST /api/auth/resend-verification
 */
export const resendVerificationEmail = asyncHandler(async (req: Request, res: Response) => {
  const { email } = req.body;

  if (!email) {
    throw new BadRequestError('電子郵件為必填欄位');
  }

  // 透過 email 查找用戶
  const user = await prisma.users.findFirst({
    where: {
      contacts: {
        email: email
      }
    },
    include: {
      contacts: true
    }
  });

  if (user && !user.verified && user.external_id) {
    const verificationToken = generateEmailVerificationToken({
      id: user.id,
      externalId: user.external_id,
    });

    await emailService.sendVerificationEmail(
      email,
      buildEmailVerificationLink(verificationToken),
      user.nickname || undefined,
      user.id
    );
  }

  const response = createSuccessResponse({
    message: '如果此電子郵件已註冊且尚未驗證，驗證郵件已發送'
  });

  res.json(response);
});

/**
 * Apple Sign In
 * POST /api/v1/auth/apple/token
 * 驗證 Apple ID Token 並登入或註冊用戶
 */
export const appleSignIn = asyncHandler(async (req: Request, res: Response) => {
  const { idToken, user, nonce } = req.body;

  // 從 request 提取裝置資訊
  const deviceInfo = extractDeviceInfo(req);

  // 使用 Apple 認證服務處理登入
  const result = await appleAuthService.handleAppleSignIn({
    idToken,
    user,
    nonce,
    deviceInfo
  });

  if (!result.success || !result.data) {
    throw new UnauthorizedError('Apple 認證失敗');
  }

  // 設定 HTTP-only Cookie
  setAuthCookie(res, result.data.token);

  // 自動認領匿名測驗結果
  if (result.data.user?.id) {
    await tryAutoClaimQuiz(req, res, result.data.user.id);
  }

  // 驗證與回傳響應
  const validatedResponse = appleSignInResponseSchema.parse(result);
  res.json(validatedResponse);
});

/**
 * 交換 Authorization Code 獲取 Token
 * POST /api/v1/auth/token
 * App 使用 auth code 換取 JWT token
 */
export const exchangeToken = asyncHandler(async (req: Request, res: Response) => {
  const { code } = req.body;

  if (!code || typeof code !== 'string') {
    throw new BadRequestError('Authorization code is required');
  }

  // 驗證並消耗 auth code
  const result = await authCodeService.exchangeAuthCode(code);

  if (!result) {
    throw new UnauthorizedError('Invalid or expired authorization code');
  }

  // 解碼 token 獲取用戶資訊
  const decoded = jwtService.verifyToken(result.token);
  if (decoded.error || typeof decoded.id !== 'number') {
    throw new UnauthorizedError('Invalid or expired authorization code');
  }
  const userId = decoded.id;

  // 設定 HTTP-only Cookie
  setAuthCookie(res, result.token);

  // 獲取用戶詳細資訊
  let userInfo: { id: string; email: string; name: string; avatar: string } = {
    id: decoded._id || String(decoded.id) || '',
    email: '',
    name: decoded.username || '',
    avatar: ''
  };

  if (!decoded.isTemp && decoded.id) {
    personaService.incrementSession(decoded.id).catch(() => undefined);
    await tryAutoClaimQuiz(req, res, decoded.id);
  }

  // 如果不是臨時用戶，獲取完整資訊
  if (!decoded.isTemp && decoded._id) {
    const userResponse = await authService.findUserByExternalId(decoded._id);
    if (userResponse.success && userResponse.data) {
      const user = userResponse.data;
      userInfo = {
        id: user.external_id || '',
        email: user.contacts?.email || '',
        name: user.nickname || '',
        avatar: user.contacts?.photo_url || ''
      };
    }
  }

  // 回傳 token（camelCase 格式，與專案一致）
  // refresh token 是另一個憑證，不能拿來打 API（daodao-server#338）；expiresIn 依實際 exp 計算（#416）
  res.json({
    ...buildTokenGrant(result.token, issueRefreshToken({
      id: userId,
      _id: decoded._id,
      isTemp: decoded.isTemp,
      username: decoded.username
    })),
    user: userInfo,
    isNewUser: result.isNewUser
  });
});

export const authController = {
  login,
  register,
  googleCallback,
  logout,
  refreshToken,
  getCurrentUser,
  forgotPassword,
  resetPassword,
  verifyEmail,
  verifyEmailGet,
  resendVerificationEmail,
  appleSignIn,
  exchangeToken
};

export default authController;
