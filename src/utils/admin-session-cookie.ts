/**
 * Admin UI 專屬 session Cookie 與 CSRF token（daodao-admin-ui#18、#20、daodao#501）
 *
 * - session Cookie：httpOnly、Secure、SameSite=Strict、Path=/、不設 Domain（host-only）。
 *   由 admin-ui 同源代理（admin-dev／admin.daodao.so/daodao-server/...）回應，
 *   所以只屬於 admin host，不會送到 f2e host，也不與 f2e 的 auth_token(_dev) 撞名或撞網域。
 *   `__Host-` 前綴讓瀏覽器拒絕任何帶 Domain 或非 Secure 的同名 Cookie，sibling 子網域無法覆寫。
 * - CSRF Cookie：admin-ui 要讀出來放進 X-CSRF-Token，所以不是 httpOnly；
 *   值是 session token 的 HMAC，偷不到 session 就算不出合法值（double-submit 綁 session）。
 */

import { createHmac, timingSafeEqual } from 'crypto';
import type { CookieOptions, Response } from 'express';

/** 與 JWT 期限（7 天）一致；不從 cookie-config 匯入以免循環相依 */
export const ADMIN_SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const COOKIE_MAX_AGE_MS = ADMIN_SESSION_MAX_AGE_MS;

export const ADMIN_SESSION_COOKIE_NAME = '__Host-daodao_admin_session';
export const ADMIN_CSRF_COOKIE_NAME = '__Host-daodao_admin_csrf';
/** 小寫：Express 的 req.get／supertest 皆不分大小寫 */
export const ADMIN_CSRF_HEADER = 'x-csrf-token';

const baseOptions = (): CookieOptions => ({
  secure: true,
  sameSite: 'strict',
  path: '/'
});

export const getAdminSessionCookieOptions = (): CookieOptions => ({
  ...baseOptions(),
  httpOnly: true,
  maxAge: COOKIE_MAX_AGE_MS
});

export const getAdminCsrfCookieOptions = (): CookieOptions => ({
  ...baseOptions(),
  httpOnly: false,
  maxAge: COOKIE_MAX_AGE_MS
});

const csrfKey = (): Buffer => {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error('JWT_SECRET environment variable is required');
  }
  // 以用途標籤衍生獨立 key，不直接拿 JWT 簽章 key 做 HMAC
  return createHmac('sha256', secret).update('daodao-admin-csrf-v1').digest();
};

/** 由 admin session token 推導 CSRF token（base64url） */
export const deriveAdminCsrfToken = (sessionToken: string): string =>
  createHmac('sha256', csrfKey()).update(sessionToken).digest('base64url');

const safeEqual = (a: string, b: string): boolean => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

/**
 * double-submit 檢查：header = Cookie = HMAC(session)，全部以 constant-time 比較。
 */
export const isValidAdminCsrfToken = (
  sessionToken: string,
  headerToken: string | undefined,
  cookieToken: string | undefined
): boolean => {
  if (!headerToken || !cookieToken) return false;
  const expected = deriveAdminCsrfToken(sessionToken);
  // 兩個比較都要做，避免以短路時間差判斷哪一個錯
  const headerOk = safeEqual(headerToken, expected);
  const cookieOk = safeEqual(cookieToken, expected);
  return headerOk && cookieOk;
};

/** 設定 admin session 與 CSRF Cookie，回傳 CSRF token */
export const setAdminSessionCookies = (res: Response, sessionToken: string): string => {
  const csrfToken = deriveAdminCsrfToken(sessionToken);
  res.cookie(ADMIN_SESSION_COOKIE_NAME, sessionToken, getAdminSessionCookieOptions());
  res.cookie(ADMIN_CSRF_COOKIE_NAME, csrfToken, getAdminCsrfCookieOptions());
  return csrfToken;
};

/** 清除 admin session 與 CSRF Cookie（屬性需與設定時一致，瀏覽器才會刪） */
export const clearAdminSessionCookies = (res: Response): void => {
   
  const { maxAge: _sessionMaxAge, ...sessionOptions } = getAdminSessionCookieOptions();
   
  const { maxAge: _csrfMaxAge, ...csrfOptions } = getAdminCsrfCookieOptions();
  res.clearCookie(ADMIN_SESSION_COOKIE_NAME, sessionOptions);
  res.clearCookie(ADMIN_CSRF_COOKIE_NAME, csrfOptions);
};

/** 取得 admin session Cookie 的值 */
export const getAdminSessionToken = (req: { cookies?: Record<string, string> }): string | undefined =>
  req.cookies?.[ADMIN_SESSION_COOKIE_NAME] || undefined;
