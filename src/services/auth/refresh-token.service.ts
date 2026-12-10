/**
 * App 用的 refresh token（daodao-server#338）
 *
 * access token 會出現在每個 API 請求的 Authorization header，外洩機會高；
 * refresh token 只在換新 token 時送出。兩者必須是不同的憑證：
 * - 以 JWT_SECRET 衍生的獨立金鑰簽章，並帶用途標記，一般登入驗證會拒收，不能拿來打 API
 * - 只帶 user id 與顯示名稱，30 天有效；角色權限在換新 access token 時從 DB 重讀
 * - 單次使用：換新時以 Redis `SET NX` 記下 jti，同一個 refresh token 第二次使用（含併發）被拒
 * - 登出時帶上的 refresh token 一併作廢；帳號停用或刪除後無法換新
 *
 * Redis 不可用時無法保證單次使用，換新直接失敗（503），不放行。
 */

import { createHmac, randomUUID } from 'crypto';
import * as jwt from 'jsonwebtoken';
import { redis } from '../database/redis.service';
import { loggerService } from '../logging/logger.service';
import { ServiceUnavailableError, UnauthorizedError } from '../../middleware/error.middleware';
import { assertSessionActive } from './session-validity.service';

export const REFRESH_TOKEN_PURPOSE = 'refresh';
const REFRESH_TOKEN_AUDIENCE = 'daodao:refresh-token';
export const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;

export interface RefreshTokenSubject {
  id: number;
  _id?: string;
  isTemp?: boolean;
  /** 顯示名稱，換新 access token 時沿用（不影響權限） */
  username?: string;
}

interface RefreshTokenClaims {
  id: number;
  _id: string;
  isTemp: boolean;
  username?: string;
  purpose: typeof REFRESH_TOKEN_PURPOSE;
  jti: string;
  exp: number;
}

const getSigningKey = (): Buffer => {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error('JWT_SECRET environment variable is required');
  }
  return createHmac('sha256', secret).update('daodao:refresh-token:v1').digest();
};

const usedKey = (jti: string): string =>
  `auth:${process.env.APP_ENV ?? process.env.NODE_ENV ?? 'development'}:refresh-used:${jti}`;

export const issueRefreshToken = (subject: RefreshTokenSubject): string =>
  jwt.sign(
    {
      id: subject.id,
      _id: subject._id ?? '',
      isTemp: subject.isTemp === true,
      ...(typeof subject.username === 'string' ? { username: subject.username } : {}),
      purpose: REFRESH_TOKEN_PURPOSE
    },
    getSigningKey(),
    {
      expiresIn: REFRESH_TOKEN_TTL_SECONDS,
      audience: REFRESH_TOKEN_AUDIENCE,
      algorithm: 'HS256',
      jwtid: randomUUID()
    }
  );

/** 驗簽章、audience 與用途；不檢查是否已使用。無效時回傳 undefined。 */
const decodeRefreshToken = (token: string): RefreshTokenClaims | undefined => {
  try {
    const decoded = jwt.verify(token, getSigningKey(), {
      audience: REFRESH_TOKEN_AUDIENCE,
      algorithms: ['HS256']
    });
    if (
      typeof decoded !== 'object' || decoded === null ||
      decoded.purpose !== REFRESH_TOKEN_PURPOSE ||
      !Number.isInteger(decoded.id) || decoded.id <= 0 ||
      typeof decoded._id !== 'string' ||
      typeof decoded.isTemp !== 'boolean' ||
      (decoded.username !== undefined && typeof decoded.username !== 'string') ||
      typeof decoded.jti !== 'string' || decoded.jti === '' ||
      typeof decoded.exp !== 'number'
    ) {
      return undefined;
    }
    return decoded as RefreshTokenClaims;
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError) return undefined; // 含 TokenExpiredError
    throw error;
  }
};

/** Redis 斷線時 ioredis 會排隊重試；設上限讓 refresh／logout 快速回 503，不卡住請求 */
const REDIS_TIMEOUT_MS = 1000;

const withTimeout = async <T>(run: Promise<T>): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Redis command timed out')), REDIS_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    return await Promise.race([run, timeout]);
  } finally {
    clearTimeout(timer);
  }
};

/** 把 jti 記為已用；回傳 true 表示這次是第一次使用。Redis 失敗或逾時拋 503。 */
const markUsed = async (claims: RefreshTokenClaims, onlyIfUnused: boolean): Promise<boolean> => {
  const ttl = Math.max(claims.exp - Math.floor(Date.now() / 1000), 1);
  try {
    const result = await withTimeout(onlyIfUnused
      ? redis.set(usedKey(claims.jti), '1', 'EX', ttl, 'NX')
      : redis.set(usedKey(claims.jti), '1', 'EX', ttl));
    return result !== null;
  } catch (error) {
    loggerService.error('Refresh token store unavailable', {
      event: 'auth_refresh_token_redis_unavailable',
      error: error instanceof Error ? error.message : String(error)
    });
    throw new ServiceUnavailableError('暫時無法更新登入狀態，請稍後再試');
  }
};

/**
 * 使用 refresh token（單次使用）：驗簽、確認帳號仍啟用，交給 `issue` 簽發新的 token，
 * 最後才把這個 refresh token 記為已用。
 * 順序的理由：簽發途中（例如讀角色時 DB 出錯）失敗的話，token 沒被作廢，App 可以重試；
 * 併發的兩次都簽了也只有搶到 SET NX 的那次回得出去，另一次回 401 並丟掉簽好的 token。
 * @throws UnauthorizedError token 無效、過期、已使用或已登出作廢，或帳號已停用／刪除
 * @throws ServiceUnavailableError Redis 不可用
 */
export const consumeRefreshToken = async <T>(
  token: unknown,
  issue: (subject: RefreshTokenSubject) => Promise<T>
): Promise<T> => {
  const claims = typeof token === 'string' && token !== '' ? decodeRefreshToken(token) : undefined;
  if (!claims) {
    throw new UnauthorizedError('無效的 refresh token');
  }
  await assertSessionActive(token as string, { id: claims.id, _id: claims._id, isTemp: claims.isTemp });
  const grant = await issue({ id: claims.id, _id: claims._id, isTemp: claims.isTemp, username: claims.username });
  if (!(await markUsed(claims, true))) {
    loggerService.warn('Refresh token reused', { event: 'auth_refresh_token_reused', userId: claims.id });
    throw new UnauthorizedError('refresh token 已失效，請重新登入');
  }
  return grant;
};

/**
 * 登出時作廢 refresh token。簽章無效或已過期的 token 本來就不能用，不寫入。
 * @returns 是否已作廢（含不需作廢的情況）
 */
export const revokeRefreshToken = async (token: unknown): Promise<boolean> => {
  const claims = typeof token === 'string' && token !== '' ? decodeRefreshToken(token) : undefined;
  if (!claims) return true;
  try {
    await markUsed(claims, false);
    return true;
  } catch {
    return false;
  }
};

export const refreshTokenService = {
  issue: issueRefreshToken,
  consume: consumeRefreshToken,
  revoke: revokeRefreshToken
};

export default refreshTokenService;
