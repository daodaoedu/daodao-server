import '../../config/openapi-registry';
import { updateBlockSchema } from '../space.validators';

// 空間資源連結與活動網址會被渲染成可點連結；不能存進可執行腳本的 scheme（daodao-f2e#963）
const UNSAFE_URLS = [
  'javascript:alert(1)',
  'JAVASCRIPT:alert(1)',
  '  javascript:alert(1)',
  '\u0001javascript:alert(1)',
  'java\tscript:alert(1)',
  'data:text/html;base64,PHNjcmlwdD4=',
  'vbscript:msgbox(1)',
  'file:///etc/passwd',
];

const SAFE_URLS = ['https://docs.google.com/document/d/abc', 'http://example.com/page'];

const linkPayload = (url: string) => ({ links: [{ name: '講義', url }] });
const eventPayload = (url: string | null) => ({ events: [{ title: '聚會', startDate: '2026-09-01', url }] });

describe('updateBlockSchema link urls', () => {
  describe.each([
    ['resources link url', linkPayload],
    ['calendar event url', eventPayload],
  ])('%s', (_name, payload) => {
    it.each(UNSAFE_URLS)('rejects %j', (url) => {
      expect(updateBlockSchema.safeParse(payload(url)).success).toBe(false);
    });

    it.each(SAFE_URLS)('accepts %s', (url) => {
      expect(updateBlockSchema.safeParse(payload(url)).success).toBe(true);
    });
  });

  it('keeps accepting scheme-less text so existing blur-save input is not rejected', () => {
    expect(updateBlockSchema.safeParse(linkPayload('docs.google.com/document/d/abc')).success).toBe(true);
  });

  it('still lets an event have no url', () => {
    expect(updateBlockSchema.safeParse(eventPayload(null)).success).toBe(true);
  });
});
