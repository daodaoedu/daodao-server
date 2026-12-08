import { z } from 'zod';

/** 允許內嵌播放的影片網域（只認 https、完整主機名比對，不吃子網域）。 */
export const ALLOWED_VIDEO_HOSTS: ReadonlySet<string> = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
  'vimeo.com',
  'www.vimeo.com',
  'player.vimeo.com',
]);

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** 只接受 http:// 或 https:// 開頭的絕對網址（擋 javascript:、data: 等 scheme）。 */
export function isHttpUrl(value: string): boolean {
  if (!/^https?:\/\//i.test(value)) return false;
  const parsed = parseUrl(value);
  return !!parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:') && !!parsed.hostname;
}

/**
 * 自由輸入的連結欄位：沒帶 scheme 的文字（例如 docs.google.com/...）照存，
 * 帶了 scheme 就必須是 http(s)，擋 javascript:、data:、vbscript: 等。
 * 先比照瀏覽器解析網址的方式去掉前後空白／控制字元、移除 tab 與換行，
 * 避免 " java\tscript:" 這類寫法繞過檢查。
 */
export function hasOnlyHttpScheme(value: string): boolean {
  const normalized = value
    // eslint-disable-next-line no-control-regex
    .replace(/^[\u0000- ]+|[\u0000- ]+$/g, '')
    .replace(/[\t\n\r]/g, '');
  if (!/^[a-z][a-z0-9+.-]*:/i.test(normalized)) return true;
  return isHttpUrl(normalized);
}

/** 影片網址必須是 https 且網域在 ALLOWED_VIDEO_HOSTS 內。 */
export function isAllowedVideoUrl(value: string): boolean {
  if (!isHttpUrl(value)) return false;
  const parsed = parseUrl(value);
  return !!parsed && parsed.protocol === 'https:' && ALLOWED_VIDEO_HOSTS.has(parsed.hostname.toLowerCase());
}

export const HTTP_URL_MESSAGE = '網址必須以 http:// 或 https:// 開頭';
export const VIDEO_URL_MESSAGE = '影片網址目前只支援 YouTube 或 Vimeo 的 https 連結';

/** 使用者提供、之後會被當成連結顯示的網址。 */
export const httpUrlSchema = (message = 'URL 格式不正確') =>
  z.string().url({ message }).refine(isHttpUrl, { message: HTTP_URL_MESSAGE });
