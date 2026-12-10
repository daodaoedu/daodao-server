import express, { type Request, type Response } from 'express';
import request from 'supertest';
import * as jwt from 'jsonwebtoken';

const VERIFIED_USER = { id: 42, external_id: 'ext-42', verified: false, nickname: 'qa' };

jest.mock('../../services/auth/auth.service', () => ({
  authService: {
    findUserByExternalId: jest.fn(),
    verifyUserEmail: jest.fn(),
  },
}));
jest.mock('../../services/database/prisma.service', () => ({
  prisma: { users: { findFirst: jest.fn() } },
}));
jest.mock('../../services/email/email.service', () => ({
  emailService: { sendVerificationEmail: jest.fn().mockResolvedValue({ success: true }) },
}));
jest.mock('../../services/email/welcome-email.service', () => ({
  sendWelcomeEmailInBackground: jest.fn(),
}));
jest.mock('../../services/logging/logger.service', () => {
  const logger = { error: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn() };
  return { __esModule: true, default: logger, loggerService: logger };
});

import { authController } from '../../controllers/auth.controller';
import { authenticate } from '../../middleware/auth';
import { globalErrorHandler } from '../../middleware/error.middleware';
import { responseEnhancerMiddleware } from '../../middleware/response-enhancer';
import { authService } from '../../services/auth/auth.service';
import { prisma } from '../../services/database/prisma.service';
import { emailService } from '../../services/email/email.service';
import { jwtService } from '../../services/jwt.service';

const FRONTEND = 'https://app.example.invalid';
const BACKEND = 'https://api.example.invalid';

const app = express();
app.use(express.json());
app.use(responseEnhancerMiddleware);
app.get('/api/v1/auth/verify-email', authController.verifyEmailGet);
app.post('/api/v1/auth/verify-email', authController.verifyEmail);
app.post('/api/v1/auth/resend-verification', authController.resendVerificationEmail);
app.post('/api/v1/auth/refresh', authController.refreshToken);
app.get('/api/v1/auth/me', authController.getCurrentUser);
app.get('/api/v1/protected', authenticate, (_req: Request, res: Response) => {
  res.json({ reached: true });
});
app.use(globalErrorHandler);

/** Ask the real resend flow for a verification mail and return the token from the emailed link. */
async function tokenFromVerificationMail(): Promise<string> {
  (prisma.users.findFirst as jest.Mock).mockResolvedValue({ ...VERIFIED_USER, contacts: { email: 'qa@example.invalid' } });
  const res = await request(app).post('/api/v1/auth/resend-verification').send({ email: 'qa@example.invalid' });
  expect(res.status).toBe(200);
  const calls = (emailService.sendVerificationEmail as jest.Mock).mock.calls;
  const link = calls[calls.length - 1][1] as string;
  const url = new URL(link);
  // 連結指向前端驗證頁，token 只在 fragment（daodao-server#205）
  expect(`${url.origin}${url.pathname}`).toBe(`${FRONTEND}/auth/verify-email`);
  const token = new URLSearchParams(url.hash.slice(1)).get('token');
  expect(token).toBeTruthy();
  return token as string;
}

function redirectOf(res: request.Response): { status: string | null; message: string | null } {
  expect(res.status).toBe(302);
  const url = new URL(res.headers.location);
  expect(`${url.origin}${url.pathname}`).toBe(`${FRONTEND}/auth/verify-email`);
  return { status: url.searchParams.get('status'), message: url.searchParams.get('message') };
}

beforeAll(() => {
  process.env.JWT_SECRET = 'test-secret-for-email-verification';
  process.env.FRONTEND_URL = FRONTEND;
  process.env.BACKEND_URL = BACKEND;
});

beforeEach(() => {
  jest.clearAllMocks();
  jest.restoreAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  (authService.findUserByExternalId as jest.Mock).mockResolvedValue({ success: true, data: { ...VERIFIED_USER } });
  (authService.verifyUserEmail as jest.Mock).mockResolvedValue({ success: true, data: { success: true } });
});

describe('email verification link token', () => {
  it('verifies the mailbox when the emailed link is opened', async () => {
    const token = await tokenFromVerificationMail();

    const res = await request(app).get('/api/v1/auth/verify-email').query({ token });

    expect(redirectOf(res)).toEqual({ status: 'success', message: 'verified' });
    expect(authService.findUserByExternalId).toHaveBeenCalledWith('ext-42');
    expect(authService.verifyUserEmail).toHaveBeenCalledWith(42);
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('also verifies through the POST endpoint', async () => {
    const token = await tokenFromVerificationMail();

    const res = await request(app).post('/api/v1/auth/verify-email').send({ token, email: 'qa@example.invalid' });

    expect(res.status).toBe(200);
    expect(authService.verifyUserEmail).toHaveBeenCalledWith(42);
  });

  it('expires within 24 hours', async () => {
    const token = await tokenFromVerificationMail();
    const decoded = jwt.decode(token) as { iat: number; exp: number };
    expect(decoded.exp - decoded.iat).toBeLessThanOrEqual(24 * 60 * 60);
  });

  it('rejects the link once it has expired', async () => {
    const token = await tokenFromVerificationMail();
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 24 * 60 * 60 * 1000 + 1000);

    const res = await request(app).get('/api/v1/auth/verify-email').query({ token });

    expect(redirectOf(res)).toEqual({ status: 'error', message: 'invalid_token' });
    expect(authService.verifyUserEmail).not.toHaveBeenCalled();
  });

  it('cannot be used to sign in to an authenticated API', async () => {
    const token = await tokenFromVerificationMail();

    const bearer = await request(app).get('/api/v1/protected').set('Authorization', `Bearer ${token}`);
    expect(bearer.status).toBe(401);
    expect(bearer.body).not.toEqual({ reached: true });

    const cookie = await request(app).get('/api/v1/protected').set('Cookie', `auth_token=${token}`);
    expect(cookie.status).toBe(401);

    const me = await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${token}`);
    expect(me.status).toBe(401);
  });

  it('cannot be exchanged for a login token through refresh', async () => {
    const token = await tokenFromVerificationMail();

    const res = await request(app).post('/api/v1/auth/refresh').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(401);
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('no longer accepts a login token as a verification link', async () => {
    const loginToken = jwtService.generateToken({ id: 42, _id: 'ext-42', isTemp: false });

    const get = await request(app).get('/api/v1/auth/verify-email').query({ token: loginToken });
    expect(redirectOf(get)).toEqual({ status: 'error', message: 'invalid_token' });

    const post = await request(app).post('/api/v1/auth/verify-email').send({ token: loginToken, email: 'qa@example.invalid' });
    expect(post.status).toBe(400);

    expect(authService.verifyUserEmail).not.toHaveBeenCalled();
  });

  it('keeps normal login tokens working on authenticated APIs', async () => {
    const loginToken = jwtService.generateToken({ id: 42, _id: 'ext-42', isTemp: false });

    const res = await request(app).get('/api/v1/protected').set('Authorization', `Bearer ${loginToken}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ reached: true });
  });
});
