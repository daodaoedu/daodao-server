/**
 * 登入 token 驗證：簽章、到期、用途，以及 session 是否仍有效（登出撤銷、帳號停用）。
 * 需登入的 middleware、/auth/me、/auth/refresh 都經由這裡。
 */

import * as jwt from 'jsonwebtoken';
import { UnauthorizedError } from '../../middleware/error.middleware';
import { isPurposeScopedToken } from '../email-verification-token.service';
import { assertSessionActive } from './session-validity.service';
import type { UserJwtPayload } from '../../types/auth.types';

/**
 * 驗證登入 token 並確認 session 仍有效。
 * @throws UnauthorizedError token 無效、過期、已登出撤銷或帳號已停用／刪除
 */
export const verifyLoginToken = async (token: string): Promise<UserJwtPayload> => {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error('JWT secret not configured');
  }

  let decoded: string | jwt.JwtPayload;
  try {
    decoded = jwt.verify(token, secret);
  } catch (error) {
    if (error instanceof jwt.TokenExpiredError) {
      throw new UnauthorizedError('認證令牌已過期');
    }
    throw new UnauthorizedError('無效的認證令牌');
  }

  if (typeof decoded !== 'object' || decoded === null || isPurposeScopedToken(decoded)) {
    throw new UnauthorizedError('無效的認證令牌');
  }

  const payload = decoded as UserJwtPayload;
  await assertSessionActive(token, payload);
  return payload;
};
