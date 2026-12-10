/**
 * daodao-admin-ui#18 regression：admin 憑證改由 server 發 httpOnly Cookie。
 * - 建立 admin session（OAuth 後的 f2e Cookie，或 localStorage 遺留 Bearer 遷移）
 *   回 Set-Cookie：session Cookie httpOnly＋Secure＋SameSite=Strict、host-only；CSRF Cookie 可讀但同樣 Strict。
 * - 非 admin 不發 Cookie。
 * - 登出由 server 清 Cookie 並撤銷 admin token。
 */
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const verifyLoginToken = jest.fn();
jest.mock('../../services/auth/login-token.service', () => ({
  verifyLoginToken: (...args: unknown[]) => verifyLoginToken(...args)
}));
const getUserRoles = jest.fn();
const getUserPermissions = jest.fn();
jest.mock('../../services/auth/auth.service', () => ({
  authService: {
    getUserRoles: (...args: unknown[]) => getUserRoles(...args),
    getUserPermissions: (...args: unknown[]) => getUserPermissions(...args)
  }
}));
const revokeToken = jest.fn();
jest.mock('../../services/auth/session-validity.service', () => ({
  sessionValidityService: { revokeToken: (...args: unknown[]) => revokeToken(...args) }
}));

import adminSessionRouter from '../admin-session.routes';
import { mountAdminCsrfGuard } from '../../middleware/admin-csrf.middleware';
import { globalErrorHandler } from '../../middleware/error.middleware';
import {
  ADMIN_SESSION_COOKIE_NAME,
  ADMIN_CSRF_COOKIE_NAME,
  ADMIN_CSRF_HEADER,
  deriveAdminCsrfToken
} from '../../utils/admin-session-cookie';
import { getAuthToken } from '../../utils/cookie-config';

const ADMIN_ORIGIN = 'https://admin-dev.daodao.so';
const ENV = { NODE_ENV: 'prod', ADMIN_FRONTEND_URL: `${ADMIN_ORIGIN}/admin`, ADMIN_CSRF_MODE: 'enforce' };
const silentLogger = { info: jest.fn(), warn: jest.fn() };
const ADMIN_PAYLOAD = { id: 42, _id: 'ext-42', username: 'admin-qa', isTemp: false, roles: ['Admin'], permissions: [] };

function app(): express.Express {
  const server = express();
  server.use(express.json());
  server.use(cookieParser());
  mountAdminCsrfGuard(server, ENV, silentLogger);
  server.use('/api/v1/admin/session', adminSessionRouter);
  server.get('/whoami-token', (req, res) => { res.json({ token: getAuthToken(req) ?? null }); });
  server.use(globalErrorHandler);
  return server;
}

function setCookies(res: request.Response): string[] {
  const raw = res.headers['set-cookie'] as unknown;
  return Array.isArray(raw) ? raw as string[] : raw ? [String(raw)] : [];
}
const cookieLine = (res: request.Response, name: string): string | undefined =>
  setCookies(res).find(line => line.startsWith(`${name}=`));
const cookieValue = (line: string): string => decodeURIComponent(line.split(';')[0].split('=').slice(1).join('='));

describe('POST /api/v1/admin/session（daodao-admin-ui#18）', () => {
  const originalSecret = process.env.JWT_SECRET;
  beforeAll(() => { process.env.JWT_SECRET = 'admin-session-test-secret'; });
  afterAll(() => { process.env.JWT_SECRET = originalSecret; });

  beforeEach(() => {
    verifyLoginToken.mockReset().mockResolvedValue(ADMIN_PAYLOAD);
    getUserRoles.mockReset().mockResolvedValue({ success: true, data: [{ name: 'Admin' }] });
    getUserPermissions.mockReset().mockResolvedValue({ success: true, data: [{ name: 'admin:all' }] });
    revokeToken.mockReset().mockResolvedValue(true);
  });

  it('legacy localStorage token（Bearer）換到 httpOnly＋Secure＋SameSite=Strict 的 host-only session Cookie', async () => {
    const res = await request(app()).post('/api/v1/admin/session').set('Authorization', 'Bearer legacy-admin-jwt');

    expect(res.status).toBe(200);
    expect(verifyLoginToken).toHaveBeenCalledWith('legacy-admin-jwt');
    const session = cookieLine(res, ADMIN_SESSION_COOKIE_NAME);
    expect(session).toBeDefined();
    expect(session).toMatch(/;\s*HttpOnly/i);
    expect(session).toMatch(/;\s*Secure/i);
    expect(session).toMatch(/;\s*SameSite=Strict/i);
    expect(session).toMatch(/;\s*Path=\/(;|$)/i);
    expect(session).not.toMatch(/;\s*Domain=/i);
    expect(ADMIN_SESSION_COOKIE_NAME.startsWith('__Host-')).toBe(true);
  });

  it('發出的是新簽的 admin token（不是原本的 f2e／legacy token），角色從 DB 重讀', async () => {
    const res = await request(app()).post('/api/v1/admin/session').set('Authorization', 'Bearer legacy-admin-jwt');

    const token = cookieValue(cookieLine(res, ADMIN_SESSION_COOKIE_NAME)!);
    expect(token).not.toBe('legacy-admin-jwt');
    const decoded = jwt.verify(token, process.env.JWT_SECRET!) as Record<string, unknown>;
    expect(decoded.id).toBe(42);
    expect(decoded.roles).toEqual(['Admin']);
    expect(decoded.permissions).toEqual(['admin:all']);
  });

  it('CSRF Cookie 可被 admin-ui 讀取（非 HttpOnly）、Secure、SameSite=Strict，值綁定 session', async () => {
    const res = await request(app()).post('/api/v1/admin/session').set('Authorization', 'Bearer legacy-admin-jwt');

    const csrf = cookieLine(res, ADMIN_CSRF_COOKIE_NAME);
    expect(csrf).toBeDefined();
    expect(csrf).not.toMatch(/HttpOnly/i);
    expect(csrf).toMatch(/;\s*Secure/i);
    expect(csrf).toMatch(/;\s*SameSite=Strict/i);
    expect(csrf).not.toMatch(/;\s*Domain=/i);
    const session = cookieValue(cookieLine(res, ADMIN_SESSION_COOKIE_NAME)!);
    expect(cookieValue(csrf!)).toBe(deriveAdminCsrfToken(session));
    // 回應本文不回傳 JWT
    expect(JSON.stringify(res.body)).not.toContain(session);
  });

  it('OAuth 後只有 f2e Cookie、同源 Origin → 升級成 admin session（不需重新登入）', async () => {
    const res = await request(app()).post('/api/v1/admin/session')
      .set('Origin', ADMIN_ORIGIN)
      .set('Cookie', 'auth_token=f2e-user-jwt');

    expect(res.status).toBe(200);
    expect(verifyLoginToken).toHaveBeenCalledWith('f2e-user-jwt');
    expect(cookieLine(res, ADMIN_SESSION_COOKIE_NAME)).toBeDefined();
  });

  it('非 admin 帳號 → 403，不發任何 admin Cookie', async () => {
    getUserRoles.mockResolvedValue({ success: true, data: [{ name: 'user' }] });
    const res = await request(app()).post('/api/v1/admin/session').set('Authorization', 'Bearer user-jwt');

    expect(res.status).toBe(403);
    expect(cookieLine(res, ADMIN_SESSION_COOKIE_NAME)).toBeUndefined();
    expect(cookieLine(res, ADMIN_CSRF_COOKIE_NAME)).toBeUndefined();
  });

  it('臨時帳號 → 403，不發 Cookie', async () => {
    verifyLoginToken.mockResolvedValue({ ...ADMIN_PAYLOAD, isTemp: true });
    const res = await request(app()).post('/api/v1/admin/session').set('Authorization', 'Bearer temp-jwt');

    expect(res.status).toBe(403);
    expect(setCookies(res).some(l => l.startsWith('__Host-'))).toBe(false);
  });

  it('沒有任何憑證 → 401', async () => {
    const res = await request(app()).post('/api/v1/admin/session');
    expect(res.status).toBe(401);
    expect(cookieLine(res, ADMIN_SESSION_COOKIE_NAME)).toBeUndefined();
  });

  it('跨站 Origin 帶 f2e Cookie 想建立 admin session → 403，不驗 token、不發 Cookie', async () => {
    const res = await request(app()).post('/api/v1/admin/session')
      .set('Origin', 'https://evil.example')
      .set('Cookie', 'auth_token=f2e-user-jwt');

    expect(res.status).toBe(403);
    expect(verifyLoginToken).not.toHaveBeenCalled();
    expect(cookieLine(res, ADMIN_SESSION_COOKIE_NAME)).toBeUndefined();
  });

  it('getAuthToken 會讀 admin session Cookie（/auth/me 等用它辨識遷移後的 admin）', async () => {
    const res = await request(app()).get('/whoami-token')
      .set('Cookie', `${ADMIN_SESSION_COOKIE_NAME}=admin-cookie-jwt`);
    expect(res.body.token).toBe('admin-cookie-jwt');
  });

  it('沒有 admin Cookie 時 getAuthToken 行為不變（f2e Cookie 優先、再 Bearer）', async () => {
    const a = await request(app()).get('/whoami-token').set('Cookie', 'auth_token=f2e').set('Authorization', 'Bearer b');
    const b = await request(app()).get('/whoami-token').set('Authorization', 'Bearer b');
    expect([a.body.token, b.body.token]).toEqual(['f2e', 'b']);
  });
});

describe('POST /api/v1/admin/session/logout', () => {
  const originalSecret = process.env.JWT_SECRET;
  beforeAll(() => { process.env.JWT_SECRET = 'admin-session-test-secret'; });
  afterAll(() => { process.env.JWT_SECRET = originalSecret; });
  beforeEach(() => { revokeToken.mockReset().mockResolvedValue(true); });

  it('撤銷 admin token 並由 server 清除兩個 admin Cookie（同屬性、已過期）', async () => {
    const session = 'admin-cookie-jwt';
    const res = await request(app()).post('/api/v1/admin/session/logout')
      .set('Origin', ADMIN_ORIGIN)
      .set('Cookie', `${ADMIN_SESSION_COOKIE_NAME}=${session}; ${ADMIN_CSRF_COOKIE_NAME}=${deriveAdminCsrfToken(session)}`)
      .set(ADMIN_CSRF_HEADER, deriveAdminCsrfToken(session));

    expect(res.status).toBe(200);
    expect(revokeToken).toHaveBeenCalledWith(session);
    for (const name of [ADMIN_SESSION_COOKIE_NAME, ADMIN_CSRF_COOKIE_NAME]) {
      const line = cookieLine(res, name);
      expect(line).toBeDefined();
      expect(line).toMatch(/Expires=Thu, 01 Jan 1970/i);
      expect(line).toMatch(/;\s*Secure/i);
      expect(line).toMatch(/;\s*Path=\//i);
    }
  });

  it('不會清掉 f2e 的 auth Cookie（f2e 登入狀態另由 /auth/logout 處理）', async () => {
    const res = await request(app()).post('/api/v1/admin/session/logout')
      .set('Origin', ADMIN_ORIGIN)
      .set('Cookie', `${ADMIN_SESSION_COOKIE_NAME}=x; auth_token=f2e`);

    expect(res.status).toBe(200);
    expect(cookieLine(res, 'auth_token')).toBeUndefined();
    expect(revokeToken).toHaveBeenCalledWith('x');
    expect(revokeToken).not.toHaveBeenCalledWith('f2e');
  });

  it('跨站登出請求 → 403，Cookie 不被清', async () => {
    const res = await request(app()).post('/api/v1/admin/session/logout')
      .set('Origin', 'https://evil.example')
      .set('Cookie', `${ADMIN_SESSION_COOKIE_NAME}=x`);

    expect(res.status).toBe(403);
    expect(revokeToken).not.toHaveBeenCalled();
    expect(cookieLine(res, ADMIN_SESSION_COOKIE_NAME)).toBeUndefined();
  });
});
