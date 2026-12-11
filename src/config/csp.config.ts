/**
 * Content Security Policy 設定（daodaoedu/daodao-server#337）
 *
 * API 主要回 JSON；會執行腳本的只有 public/ 下的內部頁面（db-info、monitor、secret）
 * 與 Swagger UI（swagger-ui-express 只載入外部 .js，不用 inline script）。
 * 因此 script-src 不再放 'unsafe-inline'：public/*.html 的 inline <script> 在啟動時
 * 計算 sha256 加入白名單，頁面改內容後重啟就會自動對上；inline 事件屬性（onclick=）一律禁止。
 */
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';

// 沒有 src 屬性的 <script>…</script>，擷取原始內容（瀏覽器就是對這段原文算 hash）
const INLINE_SCRIPT_PATTERN = /<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script\s*>/gi;

/** 回傳 HTML 內每個 inline script 的 CSP hash source（'sha256-<base64>'）。 */
export const inlineScriptHashes = (html: string): string[] => {
  const hashes: string[] = [];
  for (const match of html.matchAll(INLINE_SCRIPT_PATTERN)) {
    const digest = createHash('sha256').update(match[1], 'utf8').digest('base64');
    hashes.push(`'sha256-${digest}'`);
  }
  return hashes;
};

/** 讀取靜態目錄（不遞迴）下所有 .html 的 inline script hash；目錄不存在時回空陣列。 */
export const collectInlineScriptHashes = (publicDir: string): string[] => {
  if (!fs.existsSync(publicDir)) return [];
  const hashes = new Set<string>();
  for (const file of fs.readdirSync(publicDir)) {
    if (!file.endsWith('.html')) continue;
    const html = fs.readFileSync(path.join(publicDir, file), 'utf8');
    inlineScriptHashes(html).forEach((hash) => hashes.add(hash));
  }
  return [...hashes].sort();
};

/** helmet contentSecurityPolicy.directives */
export const buildCspDirectives = (
  publicDir: string = path.join(process.cwd(), 'public')
): Record<string, string[]> => ({
  defaultSrc: ["'self'"],
  styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
  scriptSrc: ["'self'", ...collectInlineScriptHashes(publicDir), 'https://cdn.jsdelivr.net'],
  scriptSrcAttr: ["'none'"],
  fontSrc: ["'self'", 'https://fonts.gstatic.com'],
  imgSrc: ["'self'", 'data:', 'https:'],
});
