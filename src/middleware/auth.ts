/**
 * 身份驗證中間件
 * 負責驗證使用者身份
 * 支援 Cookie 和 Authorization header 兩種認證方式
 */

import { Request, Response, NextFunction, RequestHandler } from 'express';
import { UnauthorizedError, ForbiddenError } from '../middleware/error.middleware';
import {
  UserJwtPayload,
  AuthMiddlewareOptions,
  PermissionOptions,
  AnyUser
} from '../types/auth.types';
import { isTemporaryUser } from '../utils/user-type-detection';
import { getAuthToken } from '../utils/cookie-config';
import { verifyLoginToken } from '../services/auth/login-token.service';

// AuthRequest has been deprecated in favor of the augmented Express Request type

// 使用統一的 UserJwtPayload 介面

/**
 * JWT 身份驗證中間件
 * 支援從 Cookie 或 Authorization header 取得 Token
 * @param req - Express 請求對象
 * @param res - Express 響應對象
 * @param next - Express 下一個中間件
 */
export const authenticateJWT: RequestHandler = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  // 從 Cookie 或 Authorization header 取得 token
  const token = getAuthToken(req);

  if (!token) {
    next(new UnauthorizedError('缺少認證令牌'));
    return;
  }

  let payload: UserJwtPayload;
  try {
    // 驗證簽章，並確認未登出撤銷、帳號仍啟用
    payload = await verifyLoginToken(token);
  } catch (error) {
    // 非認證錯誤（例如 DB 暫時不可用）交給錯誤處理回 5xx，避免前端誤判為登出
    next(error);
    return;
  }

  req.user = payload;
  req.isTemporary = payload.isTemp || false;
  next();
};

/**
 * 必須身份驗證中間件
 * 別名，與路由中使用的名稱保持一致
 */
export const authenticate = authenticateJWT;

/**
 * 可選身份驗證中間件
 * 如果有 token 則驗證，沒有則繼續執行
 * 支援從 Cookie 或 Authorization header 取得 Token
 * @param req - Express 請求對象
 * @param res - Express 響應對象
 * @param next - Express 下一個中間件
 */
export const optionalAuth: RequestHandler = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  // 從 Cookie 或 Authorization header 取得 token
  const token = getAuthToken(req);

  if (!token) {
    // 沒有 token，直接繼續
    next();
    return;
  }

  try {
    // 有 token 則驗證；已登出撤銷或帳號停用時視為未登入
    const payload = await verifyLoginToken(token);
    req.user = payload;
    req.isTemporary = payload.isTemp || false;
  } catch (error) {
    // 非認證錯誤（例如 DB 暫時不可用）不可默默把已登入用戶當成匿名
    if (!(error instanceof UnauthorizedError)) {
      next(error);
      return;
    }
    // token 無效，直接繼續（不拋出錯誤）
  }
  next();
};

/**
 * 角色驗證中間件
 * @param roles - 允許的角色列表
 * @returns Express 中間件
 */
export const authorizeRoles = (roles: string[]): RequestHandler => {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(new UnauthorizedError('未經授權的訪問'));
      return;
    }

    // 檢查用戶是否擁有任一所需角色
    const userRoles = req.user.roles || [];
    const hasRequiredRole = roles.some(role => userRoles.includes(role));


    if (!hasRequiredRole) {
      next(new UnauthorizedError('沒有權限執行此操作'));
      return;
    }

    next();
  };
};

/**
 * 角色要求中間件
 * 別名，與路由中使用的名稱保持一致
 */
export const requireRole = authorizeRoles;

/**
 * 進階認證中間件
 * 支援更靈活的認證選項
 * 支援從 Cookie 或 Authorization header 取得 Token
 * @param options - 認證選項
 * @returns Express 中間件
 */
export const authenticateWithOptions = (options: AuthMiddlewareOptions = {}): RequestHandler => {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const {
      required = true,
      allowTemp = true,
      permissions = [],
      roles = []
    } = options;

    // 從 Cookie 或 Authorization header 取得 token
    const token = getAuthToken(req);

    if (!token) {
      if (required) {
        next(new UnauthorizedError('缺少認證令牌'));
        return;
      } else {
        next();
        return;
      }
    }

    let payload: UserJwtPayload;
    try {
      // 驗證簽章，並確認未登出撤銷、帳號仍啟用
      payload = await verifyLoginToken(token);
    } catch (error) {
      if (required || !(error instanceof UnauthorizedError)) {
        // 非認證錯誤（例如 DB 暫時不可用）交給錯誤處理回 5xx，避免前端誤判為登出或默默當成匿名
        next(error);
      } else {
        // 非必需認證時忽略無效 token
        next();
      }
      return;
    }

    req.user = payload;
    req.isTemporary = payload.isTemp || false;

    // 檢查是否允許臨時用戶
    if (payload.isTemp && !allowTemp) {
      next(new ForbiddenError('此操作需要正式用戶身份'));
      return;
    }

    // 檢查角色權限
    if (roles.length > 0) {
      const userRoles = payload.roles || [];
      const hasRequiredRole = roles.some(role => userRoles.includes(role));
      if (!hasRequiredRole) {
        next(new ForbiddenError('缺少必要的角色權限'));
        return;
      }
    }

    // 檢查具體權限
    if (permissions.length > 0) {
      const userPermissions = payload.permissions || [];
      const hasAllPermissions = permissions.every(perm =>
        userPermissions.includes(`${perm.resource}:${perm.action}`)
      );
      if (!hasAllPermissions) {
        next(new ForbiddenError('缺少必要的操作權限'));
        return;
      }
    }

    next();
  };
};

/**
 * 權限檢查中間件
 * @param permissions - 需要的權限列表
 * @returns Express 中間件
 */
export const requirePermissions = (permissions: PermissionOptions[]): RequestHandler => {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(new UnauthorizedError('未經授權的訪問'));
      return;
    }

    const userPermissions = req.user.permissions || [];
    const hasAllPermissions = permissions.every(perm => {
      // 檢查是否允許臨時用戶
      if (req.isTemporary && !perm.allowTemp) {
        return false;
      }
      return userPermissions.includes(`${perm.resource}:${perm.action}`);
    });

    if (!hasAllPermissions) {
      next(new ForbiddenError('缺少必要的操作權限'));
      return;
    }

    next();
  };
};

/**
 * 僅限正式用戶中間件
 * 禁止臨時用戶訪問
 */
export const requireFormalUser = (req: Request, res: Response, next: NextFunction): void => {
  if (!req.user) {
    return next(new UnauthorizedError('未經授權的訪問'));
  }

  if (req.isTemporary) {
    next(new ForbiddenError('此操作僅限正式註冊用戶'));
    return;
  }

  next();
};

/**
 * 需要已驗證郵件的用戶中間件
 * 檢查用戶是否已驗證郵件
 */
export const requireEmailVerified = (req: Request, res: Response, next: NextFunction): void => {
  if (!req.user) {
    return next(new UnauthorizedError('未經授權的訪問'));
  }

  if (req.isTemporary) {
    next(new ForbiddenError('此操作需要正式用戶身份'));
    return;
  }

  if (!req.user.email_verified) {
    next(new ForbiddenError('此操作需要驗證電子郵件'));
    return;
  }

  next();
};

/**
 * 需要活躍用戶中間件
 * 檢查用戶是否處於活躍狀態
 */
export const requireActiveUser = (req: Request, res: Response, next: NextFunction): void => {
  if (!req.user) {
    return next(new UnauthorizedError('未經授權的訪問'));
  }

  if (req.user.is_active === false) {
    next(new ForbiddenError('帳戶已被停用'));
    return;
  }

  next();
};

/**
 * 需要完整個人資料中間件
 * 禁止臨時用戶訪問，要求完成註冊流程
 * 別名：與原 JavaScript 版本保持一致
 */
export const requireCompleteProfile = (req: Request, res: Response, next: NextFunction): void => {
  if (!req.user) {
    return next(new UnauthorizedError('未經授權的訪問'));
  }

  if (req.isTemporary || req.user.isTemp) {
    next(new ForbiddenError('請完成個人資料註冊'));
    return;
  }

  next();
};

/**
 * Session 認證中間件
 * 檢查 Passport session 認證
 */
export const authenticateSession = (req: Request, res: Response, next: NextFunction): void => {
  if (req.isAuthenticated && req.isAuthenticated()) {
    // 檢查是否為臨時用戶 - 使用新的類型檢測邏輯
    const user = req.user as AnyUser;
    req.isTemporary = isTemporaryUser(user);

    next();
  } else {
    next(new UnauthorizedError('未經授權的訪問'));
  }
};

/**
 * 組合認證中間件
 * 支援 Cookie、JWT Header 和 Session 三種認證方式
 * 優先順序：1. Cookie  2. Authorization header  3. Session
 */
export const authenticateAny = (req: Request, res: Response, next: NextFunction): void => {
  // 燈塔 MCP 管理委派已在前一層驗證過委派憑證並設定 req.user（僅 dev、僅白名單路由）
  if (req.lighthouseMcpDelegated && req.user) {
    next();
    return;
  }

  // 首先嘗試從 Cookie 或 Authorization header 取得 JWT
  const token = getAuthToken(req);

  if (token) {
    authenticateJWT(req, res, next);
    return;
  }

  // 如果沒有 JWT，嘗試 Session 認證
  if (req.isAuthenticated && req.isAuthenticated()) {
    authenticateSession(req, res, next);
    return;
  }

  next(new UnauthorizedError('未經授權的訪問'));
};
