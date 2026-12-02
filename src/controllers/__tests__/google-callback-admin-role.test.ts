/**
 * Regression：admin-ui 走 Google 登入（state.source=admin）時，callback 依 JWT roles 判斷是否為管理員。
 * roles 來自 roles.name，實際值是 Admin／SuperAdmin，原本只比對 admin／super_admin（大小寫不符），
 * 所有管理員都被導到 not_admin。改用與 PermissionService 同一套 isAdminRoleName。
 */
import express from 'express';
import request from 'supertest';

const getUserRoles = jest.fn();

jest.mock('../../services/auth/auth.service', () => ({
  authService: {
    getUserRoles: (...args: unknown[]) => getUserRoles(...args),
    getUserPermissions: jest.fn().mockResolvedValue({ success: true, data: [] }),
    updateLastLogin: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock('../../services/persona.service', () => ({
  personaService: { incrementSession: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('../../services/jwt.service', () => ({ jwtService: { generateToken: jest.fn(() => 'signed-token') } }));
jest.mock('../../services/database/prisma.service', () => ({ prisma: {} }));
jest.mock('../../services/email/email.service', () => ({ emailService: {} }));
jest.mock('../../services/email/welcome-email.service', () => ({ sendWelcomeEmailInBackground: jest.fn() }));
jest.mock('../../services/quiz.service', () => ({ quizService: { claimByToken: jest.fn() } }));
jest.mock('../../services/auth/apple-auth.service', () => ({ appleAuthService: {} }));
jest.mock('../../services/auth/auth-code.service', () => ({ authCodeService: {} }));
jest.mock('../../services/logging/logger.service', () => ({
  loggerService: { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
}));
jest.mock('../../services/auth/oauth-nonce.service', () => ({
  oauthNonceService: {
    verifyAndConsumeNonce: jest.fn().mockResolvedValue({ redirectUrl: 'https://admin.example.test/users' }),
  },
}));
jest.mock('../../utils/oauth-state', () => ({
  validateOAuthState: jest.fn(() => ({
    valid: true,
    state: { source: 'admin', redirectUrl: 'https://admin.example.test/users', nonce: 'nonce-0123456789abcdef' },
  })),
}));

import { googleCallback } from '../auth.controller';

const ADMIN_FRONTEND_URL = 'https://admin.example.test';

const appFor = (): express.Express => {
  const app = express();
  app.get('/cb', (req, _res, next) => {
    req.user = { id: 7, external_id: 'user-ext-7', name: '管理者' } as unknown as Express.User;
    next();
  }, googleCallback);
  return app;
};

describe('Google OAuth callback for admin-ui', () => {
  const originalAdminUrl = process.env.ADMIN_FRONTEND_URL;
  beforeAll(() => { process.env.ADMIN_FRONTEND_URL = ADMIN_FRONTEND_URL; });
  afterAll(() => { process.env.ADMIN_FRONTEND_URL = originalAdminUrl; });
  beforeEach(() => getUserRoles.mockReset());

  it.each(['Admin', 'SuperAdmin'])('redirects a %s user to the admin auth callback', async (roleName) => {
    getUserRoles.mockResolvedValue({ success: true, data: [{ name: roleName }] });
    const res = await request(appFor()).get('/cb?state=opaque-state').expect(302);
    expect(res.headers.location).toMatch(new RegExp(`^${ADMIN_FRONTEND_URL}/admin/auth/callback\\?`));
    expect(res.headers.location).not.toContain('not_admin');
  });

  it('still sends a regular User to not_admin', async () => {
    getUserRoles.mockResolvedValue({ success: true, data: [{ name: 'User' }] });
    const res = await request(appFor()).get('/cb?state=opaque-state').expect(302);
    expect(res.headers.location).toBe(`${ADMIN_FRONTEND_URL}/admin/auth/error?reason=not_admin`);
  });
});
