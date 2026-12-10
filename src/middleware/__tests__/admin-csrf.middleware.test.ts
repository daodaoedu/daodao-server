/**
 * daodao-admin-ui#20／daodao#501 regression：Cookie 認證的 admin 寫入請求，
 * 沒有合法 CSRF proof 時必須在 handler（業務副作用）之前回 403。
 *
 * 用 app.ts 同一個 mountAdminCsrfGuard 掛法；handler 只記錄「有沒有被執行」，
 * 代表 DB 副作用是否會發生。
 */
import express, { type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { mountAdminCsrfGuard } from '../admin-csrf.middleware';
import {
  ADMIN_SESSION_COOKIE_NAME,
  ADMIN_CSRF_COOKIE_NAME,
  ADMIN_CSRF_HEADER,
  deriveAdminCsrfToken
} from '../../utils/admin-session-cookie';

const ADMIN_ORIGIN = 'https://admin-dev.daodao.so';
/** 預設以 enforce 模式驗證拒絕矩陣；report／off 另有區塊 */
const ENV = {
  NODE_ENV: 'prod',
  ADMIN_FRONTEND_URL: `${ADMIN_ORIGIN}/admin`,
  JWT_SECRET: 'test-secret-for-admin-csrf',
  ADMIN_CSRF_MODE: 'enforce'
};

const SESSION = 'admin-session-jwt-value';
const USER_COOKIE = 'auth_token';

let sideEffects: string[];
const logger = { info: jest.fn(), warn: jest.fn() };

function buildApp(env: Record<string, string> = ENV): express.Express {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use(cookieParser());
  mountAdminCsrfGuard(app, env, logger);
  const record = (label: string) => (req: Request, res: Response): void => {
    sideEffects.push(`${req.method} ${label}`);
    res.json({ success: true });
  };
  app.all('/api/v1/admin/users/:id/status', record('admin-user-status'));
  app.post('/api/v1/admin/session', record('admin-session'));
  app.post('/api/v1/admin/session/logout', record('admin-session-logout'));
  app.post('/api/v1/email/retry-failed', record('email-retry-failed'));
  app.post('/api/v1/email/retry/:logId', record('email-retry-one'));
  // 使用者路由：不在 admin 範圍，行為不變
  app.post('/api/v1/follows/:userId', record('follow'));
  return app;
}

function cookies(pairs: Record<string, string>): string {
  return Object.entries(pairs).map(([k, v]) => `${k}=${v}`).join('; ');
}

const validCsrf = (): string => {
  const previous = process.env.JWT_SECRET;
  process.env.JWT_SECRET = ENV.JWT_SECRET;
  try {
    return deriveAdminCsrfToken(SESSION);
  } finally {
    process.env.JWT_SECRET = previous;
  }
};

describe('admin CSRF guard（daodao-admin-ui#20）', () => {
  const originalSecret = process.env.JWT_SECRET;
  let app: express.Express;

  beforeAll(() => { process.env.JWT_SECRET = ENV.JWT_SECRET; });
  afterAll(() => { process.env.JWT_SECRET = originalSecret; });
  beforeEach(() => {
    sideEffects = [];
    logger.info.mockReset();
    logger.warn.mockReset();
    app = buildApp();
  });

  describe('admin session Cookie（新流程，double-submit 為主控制）', () => {
    it.each(['post', 'put', 'patch', 'delete'] as const)('%s 缺 X-CSRF-Token → 403，handler 未執行', async (method) => {
      const res = await request(app)[method]('/api/v1/admin/users/7/status')
        .set('Origin', ADMIN_ORIGIN)
        .set('Cookie', cookies({ [ADMIN_SESSION_COOKIE_NAME]: SESSION, [ADMIN_CSRF_COOKIE_NAME]: validCsrf() }))
        .send({ isActive: false });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('CSRF_TOKEN_INVALID');
      expect(sideEffects).toEqual([]);
    });

    it('header 與 Cookie 一致但不是由 session 推導（偽造的一對）→ 403', async () => {
      const forged = 'a'.repeat(43);
      const res = await request(app).post('/api/v1/admin/users/7/status')
        .set('Origin', ADMIN_ORIGIN)
        .set('Cookie', cookies({ [ADMIN_SESSION_COOKIE_NAME]: SESSION, [ADMIN_CSRF_COOKIE_NAME]: forged }))
        .set(ADMIN_CSRF_HEADER, forged)
        .send({ isActive: false });

      expect(res.status).toBe(403);
      expect(sideEffects).toEqual([]);
    });

    it('header 合法但 CSRF Cookie 缺少 → 403', async () => {
      const res = await request(app).post('/api/v1/admin/users/7/status')
        .set('Origin', ADMIN_ORIGIN)
        .set('Cookie', cookies({ [ADMIN_SESSION_COOKIE_NAME]: SESSION }))
        .set(ADMIN_CSRF_HEADER, validCsrf());

      expect(res.status).toBe(403);
      expect(sideEffects).toEqual([]);
    });

    it('合法 token（header = Cookie = HMAC(session)）→ 放行，handler 執行一次', async () => {
      const token = validCsrf();
      const res = await request(app).post('/api/v1/admin/users/7/status')
        .set('Origin', ADMIN_ORIGIN)
        .set('Cookie', cookies({ [ADMIN_SESSION_COOKIE_NAME]: SESSION, [ADMIN_CSRF_COOKIE_NAME]: token }))
        .set(ADMIN_CSRF_HEADER, token)
        .send({ isActive: false });

      expect(res.status).toBe(200);
      expect(sideEffects).toEqual(['POST admin-user-status']);
    });

    it('合法 token 但來自跨站 Origin → 403', async () => {
      const token = validCsrf();
      const res = await request(app).post('/api/v1/admin/users/7/status')
        .set('Origin', 'https://evil.example')
        .set('Cookie', cookies({ [ADMIN_SESSION_COOKIE_NAME]: SESSION, [ADMIN_CSRF_COOKIE_NAME]: token }))
        .set(ADMIN_CSRF_HEADER, token);

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('CSRF_ORIGIN_REJECTED');
      expect(sideEffects).toEqual([]);
    });

    it('email retry（admin-ui 呼叫的非 /admin 寫入）同樣受保護', async () => {
      const cookie = cookies({ [ADMIN_SESSION_COOKIE_NAME]: SESSION, [ADMIN_CSRF_COOKIE_NAME]: validCsrf() });
      const a = await request(app).post('/api/v1/email/retry-failed').set('Origin', ADMIN_ORIGIN).set('Cookie', cookie);
      const b = await request(app).post('/api/v1/email/retry/12').set('Origin', ADMIN_ORIGIN).set('Cookie', cookie);

      expect([a.status, b.status]).toEqual([403, 403]);
      expect(sideEffects).toEqual([]);
    });
  });

  describe('只有 f2e 共用 Cookie（舊 admin-ui 過渡期）', () => {
    const userCookie = cookies({ [USER_COOKIE]: 'user-jwt' });

    it.each([
      ['form-urlencoded', 'application/x-www-form-urlencoded', 'isActive=false'],
      ['multipart', 'multipart/form-data; boundary=x', '--x\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n--x--\r\n'],
      ['bodyless', undefined, undefined]
    ])('跨站 Origin 送 %s → 403，handler 未執行', async (_label, contentType, body) => {
      let req = request(app).post('/api/v1/admin/users/7/status')
        .set('Origin', 'https://evil.example')
        .set('Cookie', userCookie);
      if (contentType) req = req.set('Content-Type', contentType);
      const res = await (body === undefined ? req : req.send(body));

      expect(res.status).toBe(403);
      expect(sideEffects).toEqual([]);
    });

    it('同站惡意子網域（*.daodao.so）→ 403', async () => {
      const res = await request(app).post('/api/v1/admin/users/7/status')
        .set('Origin', 'https://evil.daodao.so')
        .set('Cookie', userCookie);

      expect(res.status).toBe(403);
      expect(sideEffects).toEqual([]);
    });

    it('f2e 網域（app-dev.daodao.so）不是 admin 來源 → 403', async () => {
      const res = await request(app).post('/api/v1/admin/users/7/status')
        .set('Origin', 'https://app-dev.daodao.so')
        .set('Cookie', userCookie);

      expect(res.status).toBe(403);
      expect(sideEffects).toEqual([]);
    });

    it.each([['null'], ['（缺少）']])('Origin %s → 403', async (origin) => {
      let req = request(app).post('/api/v1/admin/users/7/status').set('Cookie', userCookie);
      if (origin === 'null') req = req.set('Origin', 'null');
      const res = await req;

      expect(res.status).toBe(403);
      expect(sideEffects).toEqual([]);
    });

    it('Sec-Fetch-Site: cross-site → 403（即使 Origin 被代理改寫）', async () => {
      const res = await request(app).post('/api/v1/admin/users/7/status')
        .set('Origin', ADMIN_ORIGIN)
        .set('Sec-Fetch-Site', 'cross-site')
        .set('Cookie', userCookie);

      expect(res.status).toBe(403);
      expect(sideEffects).toEqual([]);
    });

    it('Bearer header 當誘餌、實際帶 Cookie 的跨站請求 → 403（不因 Bearer 豁免）', async () => {
      const res = await request(app).post('/api/v1/admin/users/7/status')
        .set('Origin', 'https://evil.daodao.so')
        .set('Authorization', 'Bearer decoy')
        .set('Cookie', userCookie);

      expect(res.status).toBe(403);
      expect(sideEffects).toEqual([]);
    });

    it('passport session Cookie（connect.sid）也算 ambient credential → 跨站 403', async () => {
      const res = await request(app).post('/api/v1/admin/users/7/status')
        .set('Origin', 'https://evil.example')
        .set('Cookie', cookies({ 'connect.sid': 's%3Aabc' }));

      expect(res.status).toBe(403);
      expect(sideEffects).toEqual([]);
    });

    it('enforce：同源但只有 f2e Cookie、沒有 token → 403（沒有 proof 不放行）', async () => {
      const res = await request(app).post('/api/v1/admin/users/7/status')
        .set('Origin', ADMIN_ORIGIN)
        .set('Cookie', userCookie);

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('CSRF_LEGACY_COOKIE_REJECTED');
      expect(sideEffects).toEqual([]);
    });
  });

  describe('ADMIN_CSRF_MODE（no-lockout 上線開關）', () => {
    const legacyRequest = (target: express.Express) => request(target).post('/api/v1/admin/users/7/status')
      .set('Origin', ADMIN_ORIGIN)
      .set('Cookie', cookies({ [USER_COOKIE]: 'user-jwt' }))
      .send({ isActive: false });

    it('未設定時為 report：舊 admin-ui（無 token）照常成功，記一筆 warn 說明會被擋的原因', async () => {
      const { ADMIN_CSRF_MODE: _omit, ...withoutMode } = ENV;
      const res = await legacyRequest(buildApp(withoutMode));

      expect(res.status).toBe(200);
      expect(sideEffects).toEqual(['POST admin-user-status']);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn.mock.calls[0][1]).toMatchObject({
        event: 'admin_csrf_check', mode: 'report', result: 'fail', code: 'CSRF_LEGACY_COOKIE_REJECTED',
        method: 'POST', path: '/api/v1/admin/users/7/status', origin: ADMIN_ORIGIN
      });
    });

    it('report：跨站偽造也只記 log 不擋（尚未啟用防護，需切 enforce）', async () => {
      const res = await request(buildApp({ ...ENV, ADMIN_CSRF_MODE: 'report' }))
        .post('/api/v1/admin/users/7/status')
        .set('Origin', 'https://evil.example')
        .set('Cookie', cookies({ [USER_COOKIE]: 'user-jwt' }));

      expect(res.status).toBe(200);
      expect(logger.warn.mock.calls[0][1]).toMatchObject({ result: 'fail', code: 'CSRF_ORIGIN_REJECTED' });
    });

    it('report：新 admin-ui 帶合法 token → 記 info pass via token（用來確認可以切 enforce）', async () => {
      const token = validCsrf();
      const res = await request(buildApp({ ...ENV, ADMIN_CSRF_MODE: 'report' }))
        .post('/api/v1/admin/users/7/status')
        .set('Origin', ADMIN_ORIGIN)
        .set('Cookie', cookies({ [ADMIN_SESSION_COOKIE_NAME]: SESSION, [ADMIN_CSRF_COOKIE_NAME]: token }))
        .set(ADMIN_CSRF_HEADER, token);

      expect(res.status).toBe(200);
      expect(logger.warn).not.toHaveBeenCalled();
      expect(logger.info.mock.calls[0][1]).toMatchObject({ event: 'admin_csrf_check', result: 'pass', via: 'token' });
    });

    it('log 不包含 Cookie 或 token 值', async () => {
      const token = validCsrf();
      await request(buildApp({ ...ENV, ADMIN_CSRF_MODE: 'report' }))
        .post('/api/v1/admin/users/7/status')
        .set('Origin', ADMIN_ORIGIN)
        .set('Cookie', cookies({ [ADMIN_SESSION_COOKIE_NAME]: SESSION, [ADMIN_CSRF_COOKIE_NAME]: token }))
        .set(ADMIN_CSRF_HEADER, 'wrong');

      const logged = JSON.stringify([...logger.warn.mock.calls, ...logger.info.mock.calls]);
      expect(logged).not.toContain(SESSION);
      expect(logged).not.toContain(token);
    });

    it('off：完全不檢查、不記 log', async () => {
      const res = await request(buildApp({ ...ENV, ADMIN_CSRF_MODE: 'off' }))
        .post('/api/v1/admin/users/7/status')
        .set('Origin', 'https://evil.example')
        .set('Cookie', cookies({ [USER_COOKIE]: 'user-jwt' }));

      expect(res.status).toBe(200);
      expect(logger.warn).not.toHaveBeenCalled();
      expect(logger.info).not.toHaveBeenCalled();
    });

    it('enforce：拒絕時也記 warn（blocked）', async () => {
      await legacyRequest(app);
      expect(logger.warn.mock.calls[0][1]).toMatchObject({ mode: 'enforce', result: 'fail' });
    });
  });

  describe('豁免與不受影響的請求', () => {
    it('Bearer-only（無任何 Cookie：mobile、script、e2e）→ 放行', async () => {
      const res = await request(app).post('/api/v1/admin/users/7/status')
        .set('Authorization', 'Bearer some-jwt')
        .send({ isActive: false });

      expect(res.status).toBe(200);
      expect(sideEffects).toEqual(['POST admin-user-status']);
    });

    it.each(['get', 'head', 'options'] as const)('%s 帶 Cookie、跨站 Origin → 不受影響', async (method) => {
      const res = await request(app)[method]('/api/v1/admin/users/7/status')
        .set('Origin', 'https://evil.example')
        .set('Cookie', cookies({ [ADMIN_SESSION_COOKIE_NAME]: SESSION, [USER_COOKIE]: 'user-jwt' }));

      expect(res.status).toBe(200);
    });

    it('使用者路由（POST /api/v1/follows/:id）不受 admin guard 影響', async () => {
      const res = await request(app).post('/api/v1/follows/abc')
        .set('Origin', 'https://app-dev.daodao.so')
        .set('Cookie', cookies({ [USER_COOKIE]: 'user-jwt' }));

      expect(res.status).toBe(200);
      expect(sideEffects).toEqual(['POST follow']);
    });
  });

  describe('admin session 建立／登出（bootstrap：不要求 token，但要同源）', () => {
    it('f2e Cookie + 同源 Origin 建立 admin session → 放行', async () => {
      const res = await request(app).post('/api/v1/admin/session')
        .set('Origin', ADMIN_ORIGIN)
        .set('Cookie', cookies({ [USER_COOKIE]: 'user-jwt' }));

      expect(res.status).toBe(200);
      expect(sideEffects).toEqual(['POST admin-session']);
    });

    it('f2e Cookie + 跨站 Origin 建立 admin session → 403', async () => {
      const res = await request(app).post('/api/v1/admin/session')
        .set('Origin', 'https://evil.example')
        .set('Cookie', cookies({ [USER_COOKIE]: 'user-jwt' }));

      expect(res.status).toBe(403);
      expect(sideEffects).toEqual([]);
    });

    it('Cookie 請求缺 Origin 也沒有 Sec-Fetch-Site: same-origin → 403', async () => {
      const res = await request(app).post('/api/v1/admin/session')
        .set('Cookie', cookies({ [USER_COOKIE]: 'user-jwt' }));

      expect(res.status).toBe(403);
      expect(sideEffects).toEqual([]);
    });

    it('legacy Bearer（localStorage 遷移）→ 放行', async () => {
      const res = await request(app).post('/api/v1/admin/session').set('Authorization', 'Bearer legacy');

      expect(res.status).toBe(200);
      expect(sideEffects).toEqual(['POST admin-session']);
    });

    it('admin Cookie 但 CSRF token 遺失時仍可同源登出', async () => {
      const res = await request(app).post('/api/v1/admin/session/logout')
        .set('Origin', ADMIN_ORIGIN)
        .set('Cookie', cookies({ [ADMIN_SESSION_COOKIE_NAME]: SESSION }));

      expect(res.status).toBe(200);
      expect(sideEffects).toEqual(['POST admin-session-logout']);
    });
  });

  describe('allowlist 設定', () => {
    const tokenRequest = (target: express.Express, origin: string) => {
      const token = validCsrf();
      return request(target).post('/api/v1/admin/users/7/status')
        .set('Origin', origin)
        .set('Cookie', cookies({ [ADMIN_SESSION_COOKIE_NAME]: SESSION, [ADMIN_CSRF_COOKIE_NAME]: token }))
        .set(ADMIN_CSRF_HEADER, token);
    };

    it('沒有設定 ADMIN_FRONTEND_URL／ADMIN_ALLOWED_ORIGINS 時 fail closed', async () => {
      const unconfigured = buildApp({ NODE_ENV: 'prod', JWT_SECRET: ENV.JWT_SECRET, ADMIN_CSRF_MODE: 'enforce' });
      const res = await tokenRequest(unconfigured, ADMIN_ORIGIN);

      expect(res.status).toBe(403);
      expect(sideEffects).toEqual([]);
    });

    it('ADMIN_ALLOWED_ORIGINS 可加入額外的 admin host', async () => {
      const extra = buildApp({ ...ENV, ADMIN_ALLOWED_ORIGINS: 'https://admin.daodao.so, https://admin-feat.daodao.so' });
      const res = await tokenRequest(extra, 'https://admin-feat.daodao.so');

      expect(res.status).toBe(200);
    });

    it('本機 dev 環境允許 localhost（admin-ui vite dev server）', async () => {
      const local = buildApp({ NODE_ENV: 'development', JWT_SECRET: ENV.JWT_SECRET, ADMIN_CSRF_MODE: 'enforce' });
      const res = await tokenRequest(local, 'http://localhost:5173');

      expect(res.status).toBe(200);
    });

    it('prod 環境不允許 localhost', async () => {
      const res = await tokenRequest(app, 'http://localhost:5173');

      expect(res.status).toBe(403);
    });
  });
});
