/**
 * daodao-server#340：CORS 只對允許清單內的來源回 Access-Control-Allow-Origin
 * 正式環境不得接受任意 chrome-extension 或 localhost 來源（它們會帶著登入 Cookie 讀回回應）。
 */
import express from 'express';
import cors from 'cors';
import request from 'supertest';
import { createCorsOptions } from '../cors.config';

const buildApp = (env: Record<string, string | undefined>): express.Express => {
  const app = express();
  app.use(cors(createCorsOptions(env)));
  app.get('/api/v1/ping', (_req, res) => { res.json({ ok: true }); });
  return app;
};

const PROD_ENV = { NODE_ENV: 'prod', FRONTEND_URL: 'https://app.daodao.so' };

const REJECTED_IN_PROD = [
  'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
  'http://localhost',
  'http://localhost:3000',
  'https://localhost:8443',
  'http://localhost:4000'
];

describe('CORS 允許來源', () => {
  describe.each([
    ['prod', PROD_ENV],
    ['production', { NODE_ENV: 'production' }],
    ['NODE_ENV 未設定', {}]
  ])('正式環境（%s）', (_label, env) => {
    it.each(REJECTED_IN_PROD)('%s 的請求不回 Access-Control-Allow-Origin', async (origin) => {
      const res = await request(buildApp(env)).get('/api/v1/ping').set('Origin', origin);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });

    it.each(REJECTED_IN_PROD)('%s 的 preflight 不回 Access-Control-Allow-Origin', async (origin) => {
      const res = await request(buildApp(env))
        .options('/api/v1/ping')
        .set('Origin', origin)
        .set('Access-Control-Request-Method', 'POST');
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });
  });

  it.each([
    'https://daodao.so',
    'https://app.daodao.so',
    'https://www.daoedu.tw'
  ])('正式環境允許清單內的 %s 正常回 origin 與 credentials', async (origin) => {
    const res = await request(buildApp(PROD_ENV)).get('/api/v1/ping').set('Origin', origin);
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe(origin);
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });

  it('正式環境允許 FRONTEND_URL 設定的來源', async () => {
    const env = { NODE_ENV: 'prod', FRONTEND_URL: 'https://frontend.example.org' };
    const res = await request(buildApp(env)).get('/api/v1/ping').set('Origin', 'https://frontend.example.org');
    expect(res.headers['access-control-allow-origin']).toBe('https://frontend.example.org');
  });

  it('不在清單內的網站來源不回 Access-Control-Allow-Origin', async () => {
    const res = await request(buildApp(PROD_ENV)).get('/api/v1/ping').set('Origin', 'https://evil.example.com');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  describe.each(['dev', 'development', 'local', 'test'])('非正式環境（NODE_ENV=%s）', (nodeEnv) => {
    it.each(['http://localhost:3000', 'http://localhost:4000', 'https://localhost:8443'])(
      '本機開發來源 %s 正常回 origin',
      async (origin) => {
        const res = await request(buildApp({ NODE_ENV: nodeEnv })).get('/api/v1/ping').set('Origin', origin);
        expect(res.headers['access-control-allow-origin']).toBe(origin);
        expect(res.headers['access-control-allow-credentials']).toBe('true');
      }
    );

    it('chrome-extension 來源仍不回 Access-Control-Allow-Origin', async () => {
      const res = await request(buildApp({ NODE_ENV: nodeEnv }))
        .get('/api/v1/ping')
        .set('Origin', 'chrome-extension://abcdefghijklmnopabcdefghijklmnop');
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });
  });

  it('localhost 偽裝成子網域（localhost.evil.com）在非正式環境也不放行', async () => {
    const res = await request(buildApp({ NODE_ENV: 'dev' })).get('/api/v1/ping').set('Origin', 'http://localhost.evil.com');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});
