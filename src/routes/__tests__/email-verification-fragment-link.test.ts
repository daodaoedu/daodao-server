import express from 'express';
import request from 'supertest';

// daodao-server#205：驗證信連結的 token 不能出現在 query string（proxy／nginx log、Referer）。
// 連結改成前端頁 `/auth/verify-email#token=`，前端讀出後 POST；POST 不再需要 email。
// 舊連結（GET /api/v1/auth/verify-email?token=）在相容期仍可用。

const USER = { id: 77, external_id: 'ext-77', verified: false, nickname: 'qa' };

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
import { globalErrorHandler } from '../../middleware/error.middleware';
import { validate } from '../../middleware/validation.middleware';
import { responseEnhancerMiddleware } from '../../middleware/response-enhancer';
import { authService } from '../../services/auth/auth.service';
import { prisma } from '../../services/database/prisma.service';
import { emailService } from '../../services/email/email.service';
import { verifyEmailValidator } from '../../validators/auth.validators';

const FRONTEND = 'https://app.example.invalid';
const BACKEND = 'https://api.example.invalid';

const app = express();
app.use(express.json());
app.use(responseEnhancerMiddleware);
app.get('/api/v1/auth/verify-email', authController.verifyEmailGet);
app.post('/api/v1/auth/verify-email', validate(verifyEmailValidator, 'body'), authController.verifyEmail);
app.post('/api/v1/auth/resend-verification', authController.resendVerificationEmail);
app.use(globalErrorHandler);

let user: typeof USER;

/** 走真實的重寄流程，回傳信中的連結。 */
async function emailedLink(): Promise<URL> {
  (prisma.users.findFirst as jest.Mock).mockResolvedValue({ ...user, contacts: { email: 'qa@example.invalid' } });
  const res = await request(app).post('/api/v1/auth/resend-verification').send({ email: 'qa@example.invalid' });
  expect(res.status).toBe(200);
  const calls = (emailService.sendVerificationEmail as jest.Mock).mock.calls;
  return new URL(calls[calls.length - 1][1] as string);
}

const tokenFromFragment = (link: URL): string => {
  const token = new URLSearchParams(link.hash.slice(1)).get('token');
  expect(token).toBeTruthy();
  return token as string;
};

beforeAll(() => {
  process.env.JWT_SECRET = 'test-secret-for-email-verification-link';
  process.env.FRONTEND_URL = FRONTEND;
  process.env.BACKEND_URL = BACKEND;
});

beforeEach(() => {
  jest.clearAllMocks();
  user = { ...USER };
  (authService.findUserByExternalId as jest.Mock).mockImplementation(async () => ({ success: true, data: { ...user } }));
  (authService.verifyUserEmail as jest.Mock).mockImplementation(async () => {
    if (user.verified) return { success: true, data: { success: false } };
    user.verified = true;
    return { success: true, data: { success: true } };
  });
});

describe('verification email link keeps the token out of the query string (server#205)', () => {
  it('links to the frontend page with the token only in the fragment', async () => {
    const link = await emailedLink();

    expect(`${link.origin}${link.pathname}`).toBe(`${FRONTEND}/auth/verify-email`);
    expect(link.search).toBe('');
    expect(tokenFromFragment(link)).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/);
  });

  it('verifies with the token alone, as the frontend page posts it', async () => {
    const token = tokenFromFragment(await emailedLink());

    const res = await request(app).post('/api/v1/auth/verify-email').send({ token });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'verified' });
    expect(authService.verifyUserEmail).toHaveBeenCalledWith(77);
  });

  it('reports an already verified mailbox as success, so reopening the link is harmless', async () => {
    const token = tokenFromFragment(await emailedLink());
    await request(app).post('/api/v1/auth/verify-email').send({ token });

    const again = await request(app).post('/api/v1/auth/verify-email').send({ token });

    expect(again.status).toBe(200);
    expect(again.body.data).toMatchObject({ status: 'already_verified' });
  });

  it('rejects a missing or invalid token', async () => {
    expect((await request(app).post('/api/v1/auth/verify-email').send({ email: 'qa@example.invalid' })).status).toBe(400);
    expect((await request(app).post('/api/v1/auth/verify-email').send({ token: 'not-a-token' })).status).toBe(400);
    expect(authService.verifyUserEmail).not.toHaveBeenCalled();
  });

  it('still accepts the legacy GET link already sitting in inboxes', async () => {
    const token = tokenFromFragment(await emailedLink());

    const res = await request(app).get('/api/v1/auth/verify-email').query({ token });

    expect(res.status).toBe(302);
    const location = new URL(res.headers.location);
    expect(`${location.origin}${location.pathname}`).toBe(`${FRONTEND}/auth/verify-email`);
    expect(location.searchParams.get('status')).toBe('success');
    expect(authService.verifyUserEmail).toHaveBeenCalledWith(77);
  });
});
