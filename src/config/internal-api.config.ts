/**
 * 內部 API（worker → server）共用金鑰設定。
 *
 * INTERNAL_API_KEY 必須與 daodao-worker 同環境的 INTERNAL_API_KEY 相同
 * （server-dev ↔ worker preview、server prod ↔ worker production）。
 * 未設定或長度不足時視為未設定：內部端點回 503 且不寫入，server 照常啟動。
 */

import { createHash, timingSafeEqual } from 'node:crypto';

/** 金鑰最短長度（約 32 bytes 隨機值的 base64／hex 長度） */
export const INTERNAL_API_KEY_MIN_LENGTH = 32;

export type InternalApiKeyVerifier = (supplied: string | undefined) => boolean;

/**
 * 讀取並驗證 INTERNAL_API_KEY，回傳以 timing-safe 比較的驗證函式；未設定或格式不合時回 null。
 * @param env 環境變數（測試可注入）
 */
export function createInternalApiKeyVerifier(env: NodeJS.ProcessEnv = process.env): InternalApiKeyVerifier | null {
  const key = env.INTERNAL_API_KEY?.trim();
  if (!key) return null;
  if (key.length < INTERNAL_API_KEY_MIN_LENGTH) {
    console.error(`INTERNAL_API_KEY 長度不足 ${INTERNAL_API_KEY_MIN_LENGTH} 字元，內部 API 視為未設定`);
    return null;
  }
  const expected = createHash('sha256').update(key).digest();
  return supplied => {
    if (!supplied) return false;
    // 先雜湊成固定長度再比較，避免長度差異與逐字元比較洩漏時間資訊
    return timingSafeEqual(expected, createHash('sha256').update(supplied).digest());
  };
}
