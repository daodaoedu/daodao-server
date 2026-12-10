/**
 * Admin 寫入請求的 CSRF 防護（daodao-admin-ui#20、daodao#501 AC-01 admin 範圍）
 *
 * 決策紀錄（完整 route-policy matrix 見 server PR）：
 * - 只管「帶 ambient credential（Cookie）」的 unsafe 請求；Bearer-only 請求瀏覽器跨站送不出來，豁免。
 *   Bearer 與 Cookie 同時存在時依 Cookie 規則：getAuthToken 以 Cookie 為準，Bearer 可能只是誘餌。
 * - admin session Cookie（新流程）：主控制是 double-submit token（X-CSRF-Token = CSRF Cookie = HMAC(session)）。
 * - 只有 f2e 共用 Cookie（舊 admin-ui）：沒有 token 可驗，判定為失敗。
 * - 附加：Sec-Fetch-Site: cross-site、Origin 不在 allowlist（含 "null"）一律判定失敗。
 * - 建立／登出 admin session 不要求 token（建立前還沒有；登出要能在 token 遺失時清掉），但必須同源。
 * - ADMIN_CSRF_MODE=off|report|enforce（預設 report）：report 只記 log 不擋，enforce 才回 403。
 * enforce 時拒絕在任何 handler／authenticate 之前發生，不會有業務副作用。
 */

import type { Application, NextFunction, Request, RequestHandler, Response } from 'express';
import { LOCALHOST_ALLOWED_ENVS } from '../config/cors.config';
import { getAuthCookieName } from '../utils/cookie-config';
import { loggerService } from '../services/logging/logger.service';
import {
  ADMIN_CSRF_COOKIE_NAME,
  ADMIN_CSRF_HEADER,
  ADMIN_SESSION_COOKIE_NAME,
  isValidAdminCsrfToken
} from '../utils/admin-session-cookie';

type GuardEnv = Record<string, string | undefined>;

/** admin-ui 實際會送 mutation 的 server 路由（src/api/* 追查結果） */
export const ADMIN_CSRF_PROTECTED_PATHS: ReadonlyArray<string> = [
  '/api/v1/admin',
  '/api/v1/email/retry-failed',
  '/api/v1/email/retry'
];

/** 建立／登出 admin session：不要求 token，但必須同源 */
const SESSION_BOOTSTRAP_PATHS: ReadonlySet<string> = new Set([
  '/api/v1/admin/session',
  '/api/v1/admin/session/logout'
]);

/** passport session Cookie（admin 路由的 authenticateAny 也會吃 session） */
const PASSPORT_SESSION_COOKIE_NAME = 'connect.sid';

const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);
const LOCALHOST_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:[0-9]+)?$/;

const toOrigin = (value: string): string | null => {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
};

/** admin allowlist：ADMIN_FRONTEND_URL 的 origin ＋ ADMIN_ALLOWED_ORIGINS（逗號分隔） */
export const getAllowedAdminOrigins = (env: GuardEnv = process.env): string[] => {
  const configured = [
    env.ADMIN_FRONTEND_URL,
    ...(env.ADMIN_ALLOWED_ORIGINS ?? '').split(',')
  ];
  const origins = configured
    .map(value => value?.trim())
    .filter((value): value is string => !!value)
    .map(toOrigin)
    .filter((value): value is string => !!value && value !== 'null');
  return [...new Set(origins)];
};

export const isAllowedAdminOrigin = (origin: string, env: GuardEnv = process.env): boolean => {
  if (!origin || origin === 'null') return false;
  if (getAllowedAdminOrigins(env).includes(origin)) return true;
  return typeof env.NODE_ENV === 'string' &&
    LOCALHOST_ALLOWED_ENVS.includes(env.NODE_ENV) &&
    LOCALHOST_ORIGIN.test(origin);
};

type CsrfRejectCode =
  | 'CSRF_CROSS_SITE'
  | 'CSRF_ORIGIN_REJECTED'
  | 'CSRF_ORIGIN_MISSING'
  | 'CSRF_TOKEN_INVALID'
  | 'CSRF_LEGACY_COOKIE_REJECTED';

const REJECT_MESSAGES: Record<CsrfRejectCode, string> = {
  CSRF_CROSS_SITE: '拒絕跨站請求',
  CSRF_ORIGIN_REJECTED: '請求來源不允許',
  CSRF_ORIGIN_MISSING: '缺少請求來源',
  CSRF_TOKEN_INVALID: 'CSRF 驗證失敗，請重新整理頁面',
  CSRF_LEGACY_COOKIE_REJECTED: '請重新登入管理後台'
};

const reject = (req: Request, res: Response, code: CsrfRejectCode): void => {
  res.status(403).json({
    success: false,
    data: null,
    error: { code, message: REJECT_MESSAGES[code] },
    timestamp: new Date().toISOString(),
    ...(req.requestId && { meta: { requestId: req.requestId } })
  });
};

const requestPath = (req: Request): string => {
  const path = (req.originalUrl || req.url).split('?')[0];
  return path.length > 1 ? path.replace(/\/+$/, '') : path;
};

/**
 * 執行模式（ADMIN_CSRF_MODE）：
 * - off：完全不檢查
 * - report（預設）：照規則判定，該拒絕的只記 log 不擋——讓還沒帶 token 的舊 admin-ui 繼續可用
 * - enforce：拒絕
 */
export type AdminCsrfMode = 'off' | 'report' | 'enforce';

export const getAdminCsrfMode = (env: GuardEnv = process.env): AdminCsrfMode => {
  const value = (env.ADMIN_CSRF_MODE ?? '').trim().toLowerCase();
  return value === 'off' || value === 'enforce' ? value : 'report';
};

/** 判定結果：null = 通過；字串 = 應拒絕的原因 */
type Verdict = { outcome: 'exempt' } | { outcome: 'pass'; via: 'token' | 'origin' } | { outcome: 'reject'; code: CsrfRejectCode };

const evaluate = (req: Request, env: GuardEnv): Verdict => {
  const cookies: Record<string, string | undefined> = req.cookies ?? {};
  const adminSession = cookies[ADMIN_SESSION_COOKIE_NAME];
  const hasAmbientCredential = !!adminSession ||
    !!cookies[getAuthCookieName()] ||
    !!cookies[PASSPORT_SESSION_COOKIE_NAME];

  // Bearer-only 或匿名：瀏覽器跨站無法自帶 Authorization header；匿名交給 authenticate 回 401
  if (!hasAmbientCredential) return { outcome: 'exempt' };

  const origin = req.get('origin');
  const fetchSite = req.get('sec-fetch-site');

  if (fetchSite === 'cross-site') return { outcome: 'reject', code: 'CSRF_CROSS_SITE' };
  if (origin !== undefined && !isAllowedAdminOrigin(origin, env)) {
    return { outcome: 'reject', code: 'CSRF_ORIGIN_REJECTED' };
  }

  if (SESSION_BOOTSTRAP_PATHS.has(requestPath(req))) {
    if (origin === undefined && fetchSite !== 'same-origin') {
      return { outcome: 'reject', code: 'CSRF_ORIGIN_MISSING' };
    }
    return { outcome: 'pass', via: 'origin' };
  }

  if (adminSession) {
    const valid = isValidAdminCsrfToken(
      adminSession,
      req.get(ADMIN_CSRF_HEADER),
      cookies[ADMIN_CSRF_COOKIE_NAME]
    );
    return valid ? { outcome: 'pass', via: 'token' } : { outcome: 'reject', code: 'CSRF_TOKEN_INVALID' };
  }

  // 只有 f2e 共用 Cookie／passport session：舊 admin-ui，沒有 token 可驗
  return { outcome: 'reject', code: 'CSRF_LEGACY_COOKIE_REJECTED' };
};

export interface AdminCsrfLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export const createAdminCsrfGuard = (
  env: GuardEnv = process.env,
  logger: AdminCsrfLogger = loggerService
): RequestHandler =>
  (req: Request, res: Response, next: NextFunction): void => {
    const mode = getAdminCsrfMode(env);
    if (mode === 'off' || SAFE_METHODS.has(req.method.toUpperCase())) {
      next();
      return;
    }

    const verdict = evaluate(req, env);
    if (verdict.outcome === 'exempt') {
      next();
      return;
    }

    // 只記判定結果與來源，不記 Cookie／token 值
    const meta = {
      event: 'admin_csrf_check',
      mode,
      method: req.method,
      path: requestPath(req),
      origin: req.get('origin') ?? null,
      secFetchSite: req.get('sec-fetch-site') ?? null,
      ...(verdict.outcome === 'pass' ? { result: 'pass', via: verdict.via } : { result: 'fail', code: verdict.code })
    };

    if (verdict.outcome === 'pass') {
      logger.info('Admin CSRF check passed', meta);
      next();
      return;
    }

    if (mode === 'report') {
      logger.warn('Admin CSRF check failed (report mode, not blocked)', meta);
      next();
      return;
    }

    logger.warn('Admin CSRF check failed (blocked)', meta);
    reject(req, res, verdict.code);
  };

/** app.ts 與測試共用的掛載方式：必須在所有 admin router 之前 */
export const mountAdminCsrfGuard = (
  app: Application,
  env: GuardEnv = process.env,
  logger?: AdminCsrfLogger
): void => {
  app.use([...ADMIN_CSRF_PROTECTED_PATHS], createAdminCsrfGuard(env, logger));
};
