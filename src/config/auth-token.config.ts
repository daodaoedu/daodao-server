/**
 * 登入 token 有效期設定（daodao-server#536）
 *
 * 由 JWT_EXPIRATION 決定登入 token（access token）與 auth Cookie 的有效期。
 * 獨立成設定模組，讓 jwt.service 與 cookie-config 共用同一個值。
 */

/** 未設定 JWT_EXPIRATION 時的登入 token 有效期（7 天） */
export const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;

const DURATION_UNIT_SECONDS: Record<string, number> = {
  s: 1,
  m: 60,
  h: 60 * 60,
  d: 24 * 60 * 60,
  w: 7 * 24 * 60 * 60
};

/**
 * 解析時間長度：純數字為秒，或數字加單位 s／m／h／d／w（例如 6h、7d）。
 * 無法解析時回傳 undefined。
 */
export const parseDurationSeconds = (value: string): number | undefined => {
  const match = /^(\d+)\s*([smhdw])?$/i.exec(value.trim());
  if (!match) return undefined;
  const seconds = Number(match[1]) * DURATION_UNIT_SECONDS[(match[2] ?? 's').toLowerCase()];
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : undefined;
};

/**
 * 登入 token 有效秒數；JWT_EXPIRATION 未設定或空白時為 7 天。
 * 設了無法解析的值直接報錯，不默默改用預設值。
 */
export const getAccessTokenTtlSeconds = (): number => {
  const configured = process.env.JWT_EXPIRATION?.trim();
  if (!configured) return DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
  const seconds = parseDurationSeconds(configured);
  if (seconds === undefined) {
    throw new Error('JWT_EXPIRATION must be a positive number of seconds or a duration like 6h / 7d');
  }
  return seconds;
};
