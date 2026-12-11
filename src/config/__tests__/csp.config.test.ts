/**
 * Regression（daodaoedu/daodao-server#337）：CSP script-src／script-src-attr 原本含 'unsafe-inline'，
 * 任何注入的 <script> 或 onerror= 都能執行。改為只允許 public/*.html 既有 inline script 的 sha256。
 * 這裡用真的 helmet + express.static 送出 public 頁面，檢查瀏覽器實際收到的 header 與 HTML。
 */
import express from 'express';
import helmet from 'helmet';
import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { buildCspDirectives, inlineScriptHashes } from '../csp.config';

const publicDir = path.join(__dirname, '..', '..', '..', 'public');
const app = express();
app.use(helmet({ contentSecurityPolicy: { directives: buildCspDirectives(publicDir) } }));
app.use(express.static(publicDir));

/** Parse a CSP header into directive -> sources. */
const parseCsp = (header: string): Map<string, string[]> =>
  new Map(header.split(';').map((d) => d.trim()).filter(Boolean).map((d) => {
    const [name, ...sources] = d.split(/\s+/);
    return [name, sources] as [string, string[]];
  }));

const htmlPages = fs.readdirSync(publicDir).filter((f) => f.endsWith('.html'));

describe('Content-Security-Policy for server-rendered pages', () => {
  it.each(htmlPages)('%s: script-src has no unsafe-inline and allows each inline script by hash', async (page) => {
    const res = await request(app).get(`/${page}`).expect(200);
    const csp = parseCsp(res.headers['content-security-policy']);

    expect(csp.get('script-src')).not.toContain("'unsafe-inline'");
    expect(csp.get('script-src')).not.toContain("'unsafe-eval'");
    expect(csp.get('script-src-attr')).toEqual(["'none'"]);
    for (const hash of inlineScriptHashes(res.text)) {
      expect(csp.get('script-src')).toContain(hash);
    }
  });

  it.each(htmlPages)('%s: has no inline event-handler attributes (blocked by script-src-attr none)', (page) => {
    const html = fs.readFileSync(path.join(publicDir, page), 'utf8');
    expect(html).not.toMatch(/<[a-z][^>]*\son[a-z]+\s*=/i);
  });

  it('still lets the pages load Chart.js from jsDelivr', async () => {
    const res = await request(app).get('/monitor.html').expect(200);
    expect(parseCsp(res.headers['content-security-policy']).get('script-src')).toContain('https://cdn.jsdelivr.net');
  });
});

describe('inlineScriptHashes', () => {
  it('hashes inline script text the way browsers do and skips external scripts', () => {
    const html = '<script src="https://cdn.jsdelivr.net/npm/chart.js"></script><script>alert(1)</script>';
    // printf 'alert(1)' | openssl dgst -sha256 -binary | base64
    expect(inlineScriptHashes(html)).toEqual(["'sha256-bhHHL3z2vDgxUt0W3dWQOrprscmda2Y5pLsLg4GF+pI='"]);
  });

  it('gives no hash to markup injected after startup', () => {
    const allowed = buildCspDirectives(publicDir).scriptSrc;
    expect(allowed).not.toContain(inlineScriptHashes('<script>fetch("//evil")</script>')[0]);
  });
});
