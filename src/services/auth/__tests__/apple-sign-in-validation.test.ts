/**
 * Regression（daodaoedu/daodao-server#306）：Apple Sign In 稽核發現
 * 1. Apple 回報 email 未驗證時，仍用該 email 關聯並登入既有帳號（帳號接管）
 * 2. token 沒有 email 時，改用 request body 自填的 user.email 當帳號 email
 * 3. token 綁了 nonce，呼叫端不附 nonce 也能登入（被攔截的 token 可重放）
 * Apple 驗簽（JWKS、aud、exp）由 apple-signin-auth 負責，這裡以 mock 回傳已驗簽的 claims。
 */
const verifyIdToken = jest.fn();
jest.mock('apple-signin-auth', () => ({ __esModule: true, default: { verifyIdToken: (...a: unknown[]) => verifyIdToken(...a) } }));

const authService = {
  findUserByAppleId: jest.fn(),
  findUserByEmail: jest.fn(),
  linkAppleIdToUser: jest.fn(),
  createUserFromAppleOAuth: jest.fn(),
  findOrCreateTempUserFromApple: jest.fn(),
  getUserRoles: jest.fn().mockResolvedValue({ success: true, data: [] }),
  getUserPermissions: jest.fn().mockResolvedValue({ success: true, data: [] }),
  updateLastLogin: jest.fn(),
};
jest.mock('../auth.service', () => ({ authService }));
jest.mock('../../jwt.service', () => ({ jwtService: { generateToken: () => 'signed-token' } }));
jest.mock('../../persona.service', () => ({ personaService: { incrementSession: () => Promise.resolve() } }));
jest.mock('../../logging/logger.service', () => ({ loggerService: { error: jest.fn(), info: jest.fn(), warn: jest.fn() } }));

import { handleAppleSignIn } from '../apple-auth.service';
import { UnauthorizedError } from '../../../middleware/error.middleware';

const CLIENT_ID = 'so.daodao.app';
const claims = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  sub: 'apple-sub-1', iss: 'https://appleid.apple.com', aud: CLIENT_ID,
  exp: '9999999999', iat: '1', ...extra,
});
const victim = { id: 7, external_id: 'victim-ext', nickname: 'Victim', role_id: 2, contacts: { email: 'victim@example.test' } };

beforeAll(() => { process.env.APPLE_CLIENT_ID = CLIENT_ID; });
beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.OAUTH_DIRECT_LOGIN;
  authService.findUserByAppleId.mockResolvedValue(null);
  authService.findUserByEmail.mockResolvedValue({ success: true, data: { user: victim } });
  authService.findOrCreateTempUserFromApple.mockImplementation(async (p: { email: string }) => ({
    success: true, data: { id: 501, name: 'Apple User', email: p.email },
  }));
  authService.createUserFromAppleOAuth.mockImplementation(async (p: { email?: string }) => ({
    success: true, data: { id: 601, external_id: 'new-ext', nickname: 'Apple User', role_id: 3, contacts: { email: p.email } },
  }));
});

describe('Apple email trust', () => {
  it('does not sign into an existing account through an email Apple has not verified', async () => {
    verifyIdToken.mockResolvedValue(claims({ email: 'victim@example.test', email_verified: 'false' }));
    const result = await handleAppleSignIn({ idToken: 't' });

    expect(result.data?.user.id).not.toBe(victim.id);
    expect(authService.linkAppleIdToUser).not.toHaveBeenCalled();
  });

  it('still links an existing account when Apple verified the email', async () => {
    verifyIdToken.mockResolvedValue(claims({ email: 'victim@example.test', email_verified: 'true' }));
    const result = await handleAppleSignIn({ idToken: 't' });

    expect(result.data?.user.id).toBe(victim.id);
    expect(authService.linkAppleIdToUser).toHaveBeenCalledWith(victim.id, 'apple-sub-1');
  });

  it('ignores a client-supplied email when the token carries none (temporary user)', async () => {
    verifyIdToken.mockResolvedValue(claims());
    const result = await handleAppleSignIn({ idToken: 't', user: { email: 'someone-else@example.test' } });

    expect(result.data?.user.email).not.toBe('someone-else@example.test');
  });

  it('ignores a client-supplied email when the token carries none (direct login)', async () => {
    process.env.OAUTH_DIRECT_LOGIN = 'true';
    verifyIdToken.mockResolvedValue(claims());
    const result = await handleAppleSignIn({ idToken: 't', user: { email: 'someone-else@example.test' } });

    expect(result.data?.user.email).not.toBe('someone-else@example.test');
  });
});

describe('Apple nonce', () => {
  it('rejects a nonce-bound token presented without the nonce', async () => {
    verifyIdToken.mockResolvedValue(claims({ nonce: 'hashed-nonce' }));
    await expect(handleAppleSignIn({ idToken: 't' })).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('passes the caller nonce to Apple token verification', async () => {
    verifyIdToken.mockResolvedValue(claims({ nonce: 'hashed-nonce' }));
    await handleAppleSignIn({ idToken: 't', nonce: 'hashed-nonce' });
    expect(verifyIdToken).toHaveBeenCalledWith('t', expect.objectContaining({ audience: CLIENT_ID, nonce: 'hashed-nonce' }));
  });

  it('keeps accepting tokens issued without a nonce (current iOS flow)', async () => {
    verifyIdToken.mockResolvedValue(claims({ email: 'new@example.test', email_verified: 'true' }));
    authService.findUserByEmail.mockResolvedValue({ success: true, data: null });
    await expect(handleAppleSignIn({ idToken: 't' })).resolves.toMatchObject({ success: true });
  });
});
