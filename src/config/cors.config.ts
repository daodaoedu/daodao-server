/**
 * CORS 設定
 * 決定哪些瀏覽器來源可以帶登入 Cookie 呼叫 API 並讀回回應。
 */
import type { CorsOptions } from 'cors';

type CorsEnv = Record<string, string | undefined>;

/**
 * 放行本機 localhost 來源的 NODE_ENV 值。
 * 正式環境為 prod；未設定或其他值一律視為正式環境，不放行 localhost。
 */
export const LOCALHOST_ALLOWED_ENVS: ReadonlyArray<string> = ['dev', 'development', 'local', 'test'];

const STATIC_ALLOWED_ORIGINS: ReadonlyArray<string> = [
  'https://www.daoedu.tw',
  'https://staging-daodao-f2e.daoedu.workers.dev',
  // daodao.so 域名（正式環境）
  'https://daodao.so',
  'https://app.daodao.so',
  // daodao.so 域名（測試環境）
  'https://dev.daodao.so',
  'https://app-dev.daodao.so',
  // daodao.so 域名（Feature 環境）
  'https://feat.daodao.so',
  'https://app-feat.daodao.so'
];

const daodaoTestPattern = /^https:\/\/[\w-]+\.daodao-notion-test\.pages\.dev$/;
const daodaoSoPattern = /^https:\/\/[\w-]+\.daodao\.so$/;
const devPattern = /^https:\/\/[\w-]+\.daoedu\.workers\.dev$/;
const localhostPattern = /^https?:\/\/localhost(:[0-9]+)?$/;

const isLocalhostAllowed = (env: CorsEnv): boolean =>
  typeof env.NODE_ENV === 'string' && LOCALHOST_ALLOWED_ENVS.includes(env.NODE_ENV);

/**
 * 判斷某個 origin 是否允許跨域存取（不含 `!origin` 的情況）
 * 不接受 chrome-extension 來源：島島的擴充功能不呼叫本 API。
 */
export const isAllowedOrigin = (origin: string, env: CorsEnv = process.env): boolean => {
  const allowedOrigins = [env.FRONTEND_URL, ...STATIC_ALLOWED_ORIGINS];
  return allowedOrigins.includes(origin) ||
    daodaoTestPattern.test(origin) ||
    daodaoSoPattern.test(origin) ||
    devPattern.test(origin) ||
    (isLocalhostAllowed(env) && localhostPattern.test(origin));
};

export const createCorsOptions = (env: CorsEnv = process.env): CorsOptions => ({
  origin: (origin, callback): void => {
    // 允許沒有 origin 的請求（例如從同源或某些工具的請求）
    if (!origin || isAllowedOrigin(origin, env)) {
      callback(null, true);
    } else {
      callback(null, false);
    }
  },
  methods: 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
  credentials: true,
  optionsSuccessStatus: 204
});
