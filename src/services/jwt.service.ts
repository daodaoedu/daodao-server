/**
 * JWT 服務
 * 處理 JWT Token 的生成和驗證
 */

import * as jwt from 'jsonwebtoken';
import { isPurposeScopedToken } from './email-verification-token.service';
import { getAccessTokenTtlSeconds } from '../config/auth-token.config';

interface JwtPayload {
  id: number;
  _id?: string;
  username?: string;
  email?: string;
  isTemp?: boolean;
  roles?: string[];
  [key: string]: unknown;
}

interface JwtVerifyResult {
  error?: string;
  id?: number;
  _id?: string;
  username?: string;
  email?: string;
  isTemp?: boolean;
  roles?: string[];
  [key: string]: unknown;
}


// 移除立即檢查，改為在函數中檢查
const getJwtSecret = (): string => {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error('JWT_SECRET environment variable is required');
  }
  return secret;
};

/**
 * 生成 JWT Token
 * @param payload - JWT payload 數據
 * @returns 生成的 JWT token
 */
export const generateToken = (payload: JwtPayload): string => {
  try {
    const secret = getJwtSecret();
    return jwt.sign(payload, secret, {
      expiresIn: getAccessTokenTtlSeconds()
    });
  } catch (error) {
    console.error('Token generation failed:', error instanceof Error ? error.message : error);
    // 設定錯誤（缺 JWT_SECRET、JWT_EXPIRATION 無效）原樣拋出，方便維運看出原因
    if (error instanceof Error && /^(JWT_SECRET|JWT_EXPIRATION) /.test(error.message)) {
      throw error;
    }
    throw new Error('Token generation failed');
  }
};

/**
 * 驗證 JWT Token
 * @param token - 需要驗證的 token
 * @returns 解碼後的 payload 或錯誤信息
 */
export const verifyToken = (token: string): JwtVerifyResult => {
  try {
    const secret = getJwtSecret();
    const decoded = jwt.verify(token, secret) as JwtPayload;
    // 帶用途標記的 token（例如驗證信 token）不是登入 token
    if (isPurposeScopedToken(decoded)) {
      return { error: "Token is invalid" };
    }
    return decoded;
  } catch (error) {
    if (error instanceof jwt.TokenExpiredError) {
      console.error('Token verification failed: Token has expired');
      return { error: "Token has expired" };
    } else if (error instanceof jwt.JsonWebTokenError) {
      console.error('Token verification failed:', error.message);
      return { error: "Token is invalid" };
    } else {
      console.error('Token verification failed:', error instanceof Error ? error.message : error);
      // Re-throw the original error if it's from getJwtSecret
      if (error instanceof Error && error.message === 'JWT_SECRET environment variable is required') {
        throw error;
      }
      return { error: "Token verification failed" };
    }
  }
};

// 刷新 token 不在這裡複製舊 claims：auth.controller 的 refreshToken 會確認 session 有效並從 DB 重讀角色權限

export const jwtService = {
  generateToken,
  verifyToken,
  getAccessTokenTtlSeconds
};

export default jwtService;