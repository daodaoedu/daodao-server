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
