/**
 * 登入 session 狀態（登出撤銷清單、帳號啟用狀態）
 *
 * JWT 簽章只證明 token 是我們簽的；登出、帳號停用或刪除後，token 仍要被拒絕。
 * 驗簽在 login-token.service.ts，這裡只處理 Redis／DB 狀態。
 * 不新增 DB 欄位，改用 Redis：
 * - `revoked-token:<sha256>`：登出時撤銷「這一個」token，TTL 到 token 原本的到期時間
 * - `user-active:<users.id>`：正式用戶啟用狀態的短效快取（60 秒），停用／啟用／刪除時直接覆寫
 *
 * Redis 不可用時：撤銷清單無法確認（放行並記錄），啟用狀態改直接查 DB，停用帳號仍會被擋。
 */

import { createHash } from 'crypto';
import * as jwt from 'jsonwebtoken';
import { redis } from '../database/redis.service';
import { prisma } from '../database/prisma.service';
import { loggerService } from '../logging/logger.service';
import { UnauthorizedError } from '../../middleware/error.middleware';
import type { UserJwtPayload } from '../../types/auth.types';

export const USER_STATUS_CACHE_SECONDS = 60;
const REDIS_TIMEOUT_MS = 300;
const FALLBACK_REVOCATION_SECONDS = 7 * 24 * 60 * 60;
const FAILURE_LOG_INTERVAL_MS = 60_000;

let lastFailureLoggedAt = 0;

const keyPrefix = (): string =>
  `auth:${process.env.APP_ENV ?? process.env.NODE_ENV ?? 'development'}`;

const revokedTokenKey = (token: string): string =>
  `${keyPrefix()}:revoked-token:${createHash('sha256').update(token).digest('hex')}`;

const userStatusKey = (userId: number): string => `${keyPrefix()}:user-active:${userId}`;

/** 帶時間上限執行 Redis 指令；失敗或逾時回傳 undefined，不讓 Redis 故障拖垮登入驗證。 */
async function tryRedis<T>(operation: string, run: () => Promise<T>): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Redis command timed out')), REDIS_TIMEOUT_MS);
      timer.unref?.();
    });
    return await Promise.race([run(), timeout]);
  } catch (error) {
    const now = Date.now();
    if (now - lastFailureLoggedAt >= FAILURE_LOG_INTERVAL_MS) {
      lastFailureLoggedAt = now;
      loggerService.error('Auth session Redis unavailable', {
        event: 'auth_session_redis_unavailable',
        operation,
        error: error instanceof Error ? error.message : String(error)
      });
    }
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const readActiveFromDb = async (userId: number): Promise<boolean> => {
  const user = await prisma.users.findUnique({
    where: { id: userId },
    select: { is_active: true }
  });
  return Boolean(user) && user?.is_active !== false;
};

/** 狀態變更時覆寫快取（停用、啟用、刪除），一定蓋掉舊值。 */
const cacheUserActive = async (userId: number, isActive: boolean): Promise<boolean> => {
  const written = await tryRedis('cache-user-status', () =>
    redis.set(userStatusKey(userId), isActive ? '1' : '0', 'EX', USER_STATUS_CACHE_SECONDS));
  return written !== undefined;
};

/**
 * 請求路徑上把 DB 讀到的狀態回填快取：只在快取不存在時寫入（NX）。
 * 避免「先讀到啟用 → 管理員停用並寫入 '0' → 這個請求再寫回 '1'」讓停用延後最多 60 秒。
 */
const fillUserActiveCache = async (userId: number, isActive: boolean): Promise<void> => {
  await tryRedis('fill-user-status', () =>
    redis.set(userStatusKey(userId), isActive ? '1' : '0', 'EX', USER_STATUS_CACHE_SECONDS, 'NX'));
};

/**
 * 確認已驗簽的登入 token 仍有效：未被登出撤銷，且正式用戶帳號仍存在並啟用。
 * @throws UnauthorizedError
 */
export const assertSessionActive = async (token: string, payload: UserJwtPayload): Promise<void> => {
  const isTemp = payload.isTemp === true;
  const userId = Number(payload.id);
  const hasUserId = Number.isInteger(userId) && userId > 0;

  const keys = [revokedTokenKey(token)];
  if (!isTemp && hasUserId) keys.push(userStatusKey(userId));
  const cached = await tryRedis('read-session', () => redis.mget(...keys));

  if (cached?.[0]) {
    throw new UnauthorizedError('認證令牌已失效，請重新登入');
  }

  // 臨時用戶沒有啟用狀態，只受登出撤銷約束
  if (isTemp) return;

  if (!hasUserId) {
    throw new UnauthorizedError('無效的認證令牌');
  }

  let isActive: boolean;
  const status = cached?.[1];
  if (status === '1' || status === '0') {
    isActive = status === '1';
  } else {
    isActive = await readActiveFromDb(userId);
    if (cached) await fillUserActiveCache(userId, isActive);
  }

  if (!isActive) {
    throw new UnauthorizedError('帳戶已停用，請重新登入');
  }
};

/**
 * 登出時撤銷目前這個 token（其他裝置的 token 不受影響）。
 * 只驗簽章、不查 session 狀態：已停用帳號或已撤銷的 token 也能登出。
 * 簽章不符或已過期的 token 本來就無法使用，不寫入撤銷清單（避免偽造的 exp 塞入長效 key）。
 * @returns 撤銷清單是否已涵蓋此 token（含不需撤銷的情況）
 */
export const revokeToken = async (token: string): Promise<boolean> => {
  const secret = process.env.JWT_SECRET;
  if (!secret) return false;

  let decoded: string | jwt.JwtPayload;
  try {
    decoded = jwt.verify(token, secret);
  } catch {
    return true;
  }
  const exp = typeof decoded === 'object' && typeof decoded.exp === 'number' ? decoded.exp : undefined;
  const ttl = exp ? exp - Math.floor(Date.now() / 1000) : FALLBACK_REVOCATION_SECONDS;
  if (ttl <= 0) return true;

  const written = await tryRedis('revoke-token', () => redis.set(revokedTokenKey(token), '1', 'EX', ttl));
  return written !== undefined;
};

/**
 * 帳號啟用狀態改變（停用、啟用、刪除）後立即覆寫快取，不等 TTL。
 * @returns 是否成功寫入快取；失敗時最長 USER_STATUS_CACHE_SECONDS 秒後生效
 */
export const updateCachedUserStatus = async (userId: number, isActive: boolean): Promise<boolean> => {
  const written = await cacheUserActive(userId, isActive);
  if (!written) {
    loggerService.error('Failed to update cached user status', {
      event: 'auth_user_status_cache_write_failed',
      userId,
      isActive
    });
  }
  return written;
};

export const sessionValidityService = {
  assertSessionActive,
  revokeToken,
  updateCachedUserStatus
};

export default sessionValidityService;
