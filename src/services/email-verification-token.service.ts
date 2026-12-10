/**
 * Email 驗證連結專用 token
 *
 * 驗證信連結會經過 proxy／CDN 存取紀錄，所以連結裡不能放登入 token。
 * 這裡簽發的 token：
 * - 只帶 user id 與用途標記，24 小時內有效
 * - 用由 JWT_SECRET 衍生的獨立金鑰簽章，一般登入驗證（jwt.verify(token, JWT_SECRET)）會因簽章不符而拒收
 * - 驗證端只收帶本用途標記與 audience 的 token，登入 token 不能拿來驗證信箱
 */

import { createHmac } from 'crypto';
import * as jwt from 'jsonwebtoken';

export const EMAIL_VERIFICATION_PURPOSE = 'email_verification';
const EMAIL_VERIFICATION_AUDIENCE = 'daodao:email-verification';
const EMAIL_VERIFICATION_TTL = '24h';

interface EmailVerificationClaims {
  id: number;
  _id: string;
  purpose: typeof EMAIL_VERIFICATION_PURPOSE;
}

export type EmailVerificationTokenResult =
  | { ok: true; userId: number; externalId: string }
  | { ok: false; reason: 'expired' | 'invalid' };

const getSigningKey = (): Buffer => {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error('JWT_SECRET environment variable is required');
  }
  return createHmac('sha256', secret).update('daodao:email-verification:v1').digest();
};

export const generateEmailVerificationToken = (user: { id: number; externalId: string }): string => {
  const claims: EmailVerificationClaims = {
    id: user.id,
    _id: user.externalId,
    purpose: EMAIL_VERIFICATION_PURPOSE
  };
  return jwt.sign(claims, getSigningKey(), {
    expiresIn: EMAIL_VERIFICATION_TTL,
    audience: EMAIL_VERIFICATION_AUDIENCE,
    algorithm: 'HS256'
  });
};

export const verifyEmailVerificationToken = (token: string): EmailVerificationTokenResult => {
  try {
    const decoded = jwt.verify(token, getSigningKey(), {
      audience: EMAIL_VERIFICATION_AUDIENCE,
      algorithms: ['HS256']
    });
    if (
      typeof decoded !== 'object' ||
      decoded === null ||
      decoded.purpose !== EMAIL_VERIFICATION_PURPOSE ||
      typeof decoded.id !== 'number' ||
      typeof decoded._id !== 'string' ||
      decoded._id === ''
    ) {
      return { ok: false, reason: 'invalid' };
    }
    return { ok: true, userId: decoded.id, externalId: decoded._id };
  } catch (error) {
    if (error instanceof jwt.TokenExpiredError) {
      return { ok: false, reason: 'expired' };
    }
    if (error instanceof jwt.JsonWebTokenError) {
      return { ok: false, reason: 'invalid' };
    }
    throw error;
  }
};

/**
 * 驗證信連結（daodao-server#205）
 *
 * token 放在前端頁面的 fragment（`#token=`）：瀏覽器不會把 fragment 送給任何 server，
 * 也不會放進 Referer，所以 token 不會留在 proxy／CDN／nginx 存取紀錄。
 * 前端頁讀出 token、從網址列移除後，以 POST /api/v1/auth/verify-email 的 body 送回。
 */
export const buildEmailVerificationLink = (token: string): string => {
  const frontendUrl = (process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/+$/, '');
  return `${frontendUrl}/auth/verify-email#token=${encodeURIComponent(token)}`;
};

/** 帶有用途標記的 token（例如驗證信 token）不是登入 token。 */
export const isPurposeScopedToken = (payload: unknown): boolean =>
  typeof payload === 'object' && payload !== null && 'purpose' in payload;

export const emailVerificationTokenService = {
  generate: generateEmailVerificationToken,
  verify: verifyEmailVerificationToken
};

export default emailVerificationTokenService;
