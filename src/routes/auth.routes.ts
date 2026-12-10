/**
 * 認證路由
 * 處理用戶認證相關的路由
 */

import { Router } from 'express';
import { z } from 'zod';
import { registry } from '../config/openapi-registry';
import { authController } from '../controllers/auth.controller';
import {
  authenticateGoogle,
  authenticateGoogleCallback
} from '../services/auth/oauth.service';
import { validate } from '../middleware/validation.middleware';
import { strictLimiter, authLimiter, tokenExchangeLimiter } from '../middleware/rate-limit.middleware';
import {
  loginValidator,
  registerValidator,
  forgotPasswordValidator,
  resetPasswordValidator,
  verifyEmailValidator,
  resendVerificationValidator,
  oauthStateValidator,
  appleSignInValidator,
  loginSuccessResponseSchema,
  logoutResponseSchema,
  refreshTokenResponseSchema,
  verifyEmailResponseSchema,
  resendVerificationResponseSchema,
  getCurrentUserResponseSchema,
  appleSignInResponseSchema
} from '../validators/auth.validators';
import { apiSuccessResponseSchema } from '../validators/api-response.validators';
import { createDevLoginRouter } from './dev-login.routes';

const router = Router();

// ============================================================================
// OpenAPI 路由定義（使用 registry.registerPath）
// ============================================================================

/**
 * POST /api/v1/auth/login - 用戶登入
 */
registry.registerPath({
  method: 'post',
  path: '/api/v1/auth/login',
  tags: ['Authentication'],
  summary: '用戶登入',
  description: '使用電子郵件和密碼進行用戶登入',
  request: {
    body: {
      content: {
        'application/json': {
          schema: loginValidator
        }
      }
    }
  },
  responses: {
    200: {
      description: '登入成功',
      content: {
        'application/json': {
          schema: loginSuccessResponseSchema
        }
      }
    },
    400: { $ref: '#/components/responses/BadRequestError' },
    401: { $ref: '#/components/responses/UnauthorizedError' },
    429: {
      description: '同一 IP 的認證請求超過 10 次／15 分鐘（登入與註冊共用額度）',
      headers: {
        'Retry-After': { description: '重試前需等待的秒數', schema: { type: 'integer' } }
      },
      content: {
        'application/json': {
          schema: z.object({
            success: z.literal(false),
            message: z.string(),
            error: z.literal('AUTH_RATE_LIMIT_EXCEEDED'),
            retryAfter: z.literal(900)
          })
        }
      }
    },
    500: { $ref: '#/components/responses/InternalServerError' }
  }
});

/**
 * POST /auth/login
 * 用戶登入
 * 請求體：LoginRequest - 包含 email, password, rememberMe
 */
router.post('/login',
  authLimiter,
  validate(loginValidator, 'body'),
  authController.login
);

/**
 * POST /api/v1/auth/register - 用戶註冊
 */
registry.registerPath({
  method: 'post',
  path: '/api/v1/auth/register',
  tags: ['Authentication'],
  summary: '用戶註冊',
  description: '註冊新用戶帳號',
  request: {
    body: {
      content: {
        'application/json': {
          schema: registerValidator
        }
      }
    }
  },
  responses: {
    201: {
      description: '註冊成功',
      content: {
        'application/json': {
          schema: loginSuccessResponseSchema
        }
      }
    },
    400: { $ref: '#/components/responses/BadRequestError' },
    409: {
      description: '用戶已存在',
      content: {
        'application/json': {
          schema: z.object({
            success: z.boolean(),
            data: z.null(),
            error: z.object({
              code: z.string(),
              message: z.string()
            })
          }).openapi({
            description: '用戶已存在錯誤響應'
          })
        }
      }
    },
    429: {
      description: '同一 IP 的認證請求超過 10 次／15 分鐘（登入與註冊共用額度）',
      headers: {
        'Retry-After': { description: '重試前需等待的秒數', schema: { type: 'integer' } }
      },
      content: {
        'application/json': {
          schema: z.object({
            success: z.literal(false),
            message: z.string(),
            error: z.literal('AUTH_RATE_LIMIT_EXCEEDED'),
            retryAfter: z.literal(900)
          })
        }
      }
    },
    500: { $ref: '#/components/responses/InternalServerError' }
  }
});

/**
 * POST /auth/register
 * 用戶註冊
 * 請求體：RegisterRequest - 包含 username, email, password, confirmPassword, name
 */
router.post('/register',
  authLimiter,
  validate(registerValidator, 'body'),
  authController.register
);

/**
 * POST /api/v1/auth/logout - 用戶登出
 */
registry.registerPath({
  method: 'post',
  path: '/api/v1/auth/logout',
  tags: ['Authentication'],
  summary: '用戶登出',
  description: '登出當前用戶會話。App 可在 body 帶 refreshToken，一併作廢，之後不能再用它換新 token。',
  request: {
    body: {
      required: false,
      content: {
        'application/json': {
          schema: z.object({
            refreshToken: z.string().optional().describe('App 的 refresh token（/auth/token 或 /auth/refresh 發的）')
          })
        }
      }
    }
  },
  responses: {
    200: {
      description: '登出成功',
      content: {
        'application/json': {
          schema: logoutResponseSchema
        }
      }
    },
    401: { $ref: '#/components/responses/UnauthorizedError' },
    500: { $ref: '#/components/responses/InternalServerError' }
  },
  security: [{ bearerAuth: [] }]
});

/**
 * POST /auth/logout
 * 用戶登出
 * 不經 session 驗證：已停用帳號、已撤銷的 token 或 DB 暫時不可用時，仍要撤銷並清掉 Cookie
 */
router.post('/logout',
  authController.logout
);

/**
 * POST /api/v1/auth/refresh - 刷新認證令牌
 */
registry.registerPath({
  method: 'post',
  path: '/api/v1/auth/refresh',
  tags: ['Authentication'],
  summary: '刷新認證令牌',
  description: [
    'Web：不帶 body，以 Cookie 或 Authorization header 的登入 token 換新 token，回傳 { success, data: { token } }。',
    'App：body 帶 /auth/token 發的 refreshToken，回傳 { accessToken, tokenType: "Bearer", expiresIn, refreshToken }（同 /auth/token 形狀）；',
    'refresh token 單次使用，用過、登出時作廢或帳號停用後回 401；無法記錄使用狀態時回 503。'
  ].join(''),
  request: {
    body: {
      required: false,
      content: {
        'application/json': {
          schema: z.object({
            refreshToken: z.string().optional().describe('App 的 refresh token；不能用 access token 代替')
          })
        }
      }
    }
  },
  responses: {
    200: {
      // App（body 帶 refreshToken）的回應形狀寫在 description；schema 只列 Web 形狀，
      // 避免產生的前端型別變成 union 而影響 web 既有讀法
      description: '刷新成功',
      content: {
        'application/json': {
          schema: refreshTokenResponseSchema
        }
      }
    },
    401: { $ref: '#/components/responses/UnauthorizedError' },
    500: { $ref: '#/components/responses/InternalServerError' },
    503: { description: '暫時無法記錄 refresh token 使用狀態，請稍後再試' }
  },
  security: [{ bearerAuth: [] }]
});

/**
 * POST /auth/refresh
 * 刷新認證令牌
 * 支援從 Cookie 或 Authorization header 取得 Token
 */
router.post('/refresh',
  authController.refreshToken
);

/**
 * GET /api/v1/auth/me - 獲取當前用戶資訊
 */
registry.registerPath({
  method: 'get',
  path: '/api/v1/auth/me',
  tags: ['Authentication'],
  summary: '獲取當前用戶資訊',
  description: '根據認證令牌獲取當前登入用戶的詳細資訊，支援從 Cookie 或 Authorization header 取得 Token',
  responses: {
    200: {
      description: '成功獲取用戶資訊',
      content: {
        'application/json': {
          schema: getCurrentUserResponseSchema
        }
      }
    },
    401: { $ref: '#/components/responses/UnauthorizedError' },
    404: { $ref: '#/components/responses/NotFoundError' },
    500: { $ref: '#/components/responses/InternalServerError' }
  },
  security: [{ bearerAuth: [] }]
});

/**
 * GET /auth/me
 * 獲取當前用戶資訊
 * 支援從 Cookie 或 Authorization header 取得 Token
 */
router.get('/me',
  authController.getCurrentUser
);

/**
 * POST /api/v1/auth/forgot-password - 請求密碼重設
 */
registry.registerPath({
  method: 'post',
  path: '/api/v1/auth/forgot-password',
  tags: ['Authentication'],
  summary: '請求密碼重設',
  description: '發送密碼重設連結到指定電子郵件',
  request: {
    body: {
      content: {
        'application/json': {
          schema: forgotPasswordValidator
        }
      }
    }
  },
  responses: {
    200: {
      description: '重設郵件已發送',
      content: {
        'application/json': {
          schema: apiSuccessResponseSchema(
            z.object({
              message: z.string()
            })
          )
        }
      }
    },
    400: { $ref: '#/components/responses/BadRequestError' },
    404: { $ref: '#/components/responses/NotFoundError' },
    500: { $ref: '#/components/responses/InternalServerError' }
  }
});

/**
 * POST /auth/forgot-password
 * 請求密碼重設
 * 請求體：{ email }
 */
router.post('/forgot-password',
  validate(forgotPasswordValidator, 'body'),
  authController.forgotPassword
);

/**
 * POST /api/v1/auth/reset-password - 確認密碼重設
 */
registry.registerPath({
  method: 'post',
  path: '/api/v1/auth/reset-password',
  tags: ['Authentication'],
  summary: '確認密碼重設',
  description: '使用重設令牌設定新密碼',
  request: {
    body: {
      content: {
        'application/json': {
          schema: resetPasswordValidator
        }
      }
    }
  },
  responses: {
    200: {
      description: '密碼重設成功',
      content: {
        'application/json': {
          schema: apiSuccessResponseSchema(
            z.object({
              message: z.string()
            })
          )
        }
      }
    },
    400: { $ref: '#/components/responses/BadRequestError' },
    401: { $ref: '#/components/responses/UnauthorizedError' },
    500: { $ref: '#/components/responses/InternalServerError' }
  }
});

/**
 * POST /auth/reset-password
 * 確認密碼重設
 * 請求體：{ token, newPassword, confirmPassword }
 */
router.post('/reset-password',
  validate(resetPasswordValidator, 'body'),
  authController.resetPassword
);

/**
 * POST /api/v1/auth/verify-email - 驗證電子郵件
 */
registry.registerPath({
  method: 'post',
  path: '/api/v1/auth/verify-email',
  tags: ['Authentication'],
  summary: '驗證電子郵件',
  description: '前端驗證頁從驗證信連結的 fragment（#token=）讀出 token 後呼叫。只需 token；data.status 為 verified 或 already_verified。無效或過期 token 回 400。',
  request: {
    body: {
      content: {
        'application/json': {
          schema: verifyEmailValidator
        }
      }
    }
  },
  responses: {
    200: {
      description: '郵件驗證成功',
      content: {
        'application/json': {
          schema: verifyEmailResponseSchema
        }
      }
    },
    400: { $ref: '#/components/responses/BadRequestError' },
    401: { $ref: '#/components/responses/UnauthorizedError' },
    500: { $ref: '#/components/responses/InternalServerError' }
  }
});

/**
 * POST /auth/verify-email
 * 驗證電子郵件
 * 請求體：{ token, email }
 */
router.post('/verify-email',
  validate(verifyEmailValidator, 'body'),
  authController.verifyEmail
);

/**
 * GET /api/v1/auth/verify-email - 驗證電子郵件（連結點擊）
 */
registry.registerPath({
  method: 'get',
  path: '/api/v1/auth/verify-email',
  tags: ['Authentication'],
  summary: '驗證電子郵件（舊版連結，相容用）',
  description: '只供 daodao-server#205 前寄出的驗證信連結使用（token 在 query string）；新驗證信改用前端頁 #token= 搭配 POST。驗證 token 24 小時到期，部署後 24 小時即無有效舊連結。',
  deprecated: true,
  request: {
    query: z.object({
      token: z.string().openapi({
        description: '電子郵件驗證令牌',
        example: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...'
      })
    })
  },
  responses: {
    302: {
      description: '驗證後重定向到前端頁面'
    },
    400: { $ref: '#/components/responses/BadRequestError' },
    404: { $ref: '#/components/responses/NotFoundError' },
    500: { $ref: '#/components/responses/InternalServerError' }
  }
});

/**
 * GET /auth/verify-email
 * 驗證電子郵件（從郵件連結點擊）
 * 查詢參數：token
 * 驗證後重定向到前端頁面
 */
router.get('/verify-email', authController.verifyEmailGet);

/**
 * POST /api/v1/auth/resend-verification - 重新發送驗證郵件
 */
registry.registerPath({
  method: 'post',
  path: '/api/v1/auth/resend-verification',
  tags: ['Authentication'],
  summary: '重新發送驗證郵件',
  description: '重新發送電子郵件驗證連結到指定郵箱',
  request: {
    body: {
      content: {
        'application/json': {
          schema: resendVerificationValidator
        }
      }
    }
  },
  responses: {
    200: {
      description: '驗證郵件已重新發送',
      content: {
        'application/json': {
          schema: resendVerificationResponseSchema
        }
      }
    },
    400: { $ref: '#/components/responses/BadRequestError' },
    404: { $ref: '#/components/responses/NotFoundError' },
    500: { $ref: '#/components/responses/InternalServerError' }
  }
});

/**
 * POST /auth/resend-verification
 * 重新發送驗證郵件
 * 請求體：{ email }
 * 使用嚴格速率限制防止郵件濫發
 */
router.post('/resend-verification',
  strictLimiter,
  validate(resendVerificationValidator, 'body'),
  authController.resendVerificationEmail
);

// Google OAuth 路由

/**
 * GET /api/v1/auth/google - 開始 Google OAuth 認證
 */
registry.registerPath({
  method: 'get',
  path: '/api/v1/auth/google',
  tags: ['Authentication'],
  summary: '開始 Google OAuth 認證',
  description: '重定向到 Google OAuth 授權頁面',
  responses: {
    302: {
      description: '重定向到 Google OAuth 授權頁面'
    },
    500: { $ref: '#/components/responses/InternalServerError' }
  }
});

/**
 * GET /auth/google
 * 開始 Google OAuth 認證
 * 重定向到 Google OAuth 授權頁面
 */
router.get('/google', authenticateGoogle);

/**
 * GET /api/v1/auth/google/callback - Google OAuth 回調
 */
registry.registerPath({
  method: 'get',
  path: '/api/v1/auth/google/callback',
  tags: ['Authentication'],
  summary: 'Google OAuth 回調',
  description: '處理 Google OAuth 認證回調',
  request: {
    query: oauthStateValidator
  },
  responses: {
    200: {
      description: 'Google 認證成功',
      content: {
        'application/json': {
          schema: loginSuccessResponseSchema
        }
      }
    },
    302: {
      description: '重定向到前端應用'
    },
    401: { $ref: '#/components/responses/UnauthorizedError' },
    500: { $ref: '#/components/responses/InternalServerError' }
  }
});

/**
 * GET /auth/google/callback
 * Google OAuth 回調
 * 處理 Google OAuth 認證回調
 * 查詢參數：code, state (由 Google 提供)
 */
router.get('/google/callback',
  authenticateGoogleCallback,
  authController.googleCallback
);

/**
 * GET /api/v1/auth/google/failure - Google OAuth 認證失敗
 */
registry.registerPath({
  method: 'get',
  path: '/api/v1/auth/google/failure',
  tags: ['Authentication'],
  summary: 'Google OAuth 認證失敗',
  description: '返回 Google 認證失敗錯誤',
  responses: {
    401: {
      description: 'Google 認證失敗',
      content: {
        'application/json': {
          schema: z.object({
            success: z.boolean(),
            error: z.object({
              type: z.string(),
              message: z.string()
            })
          }).openapi({
            description: 'Google 認證失敗錯誤響應'
          })
        }
      }
    }
  }
});

/**
 * GET /auth/google/failure
 * Google OAuth 認證失敗
 * 返回認證失敗錯誤
 */
router.get('/google/failure', (req, res) => {
  res.status(401).json({
    success: false,
    error: {
      type: 'unauthorized',
      message: 'Google 認證失敗'
    }
  });
});

// Apple Sign In 路由

/**
 * POST /api/v1/auth/apple/token - Apple Sign In 登入
 */
registry.registerPath({
  method: 'post',
  path: '/api/v1/auth/apple/token',
  tags: ['Authentication'],
  summary: 'Apple Sign In 登入',
  description: '驗證 Apple ID Token 並登入或註冊用戶。iOS App 使用 AuthenticationServices 框架獲取 ID Token 後，發送到此端點進行驗證。首次登入時，Apple 會提供用戶名稱和 email，需由 iOS App 在請求中一併傳送。',
  request: {
    body: {
      content: {
        'application/json': {
          schema: appleSignInValidator
        }
      }
    }
  },
  responses: {
    200: {
      description: 'Apple 認證成功',
      content: {
        'application/json': {
          schema: appleSignInResponseSchema
        }
      }
    },
    400: { $ref: '#/components/responses/BadRequestError' },
    401: { $ref: '#/components/responses/UnauthorizedError' },
    500: { $ref: '#/components/responses/InternalServerError' }
  }
});

/**
 * POST /auth/apple/token
 * Apple Sign In 登入
 * 請求體：AppleSignInRequest - 包含 idToken, user (可選), nonce (可選)
 */
router.post('/apple/token',
  authLimiter,
  validate(appleSignInValidator, 'body'),
  authController.appleSignIn
);

// Token Exchange 路由（App OAuth 使用）

/**
 * POST /api/v1/auth/token - 交換 Authorization Code 獲取 Token
 */
registry.registerPath({
  method: 'post',
  path: '/api/v1/auth/token',
  tags: ['Authentication'],
  summary: '交換 Authorization Code 獲取 Token',
  description: 'App 使用 OAuth 流程取得的 authorization code 交換 JWT token。此 endpoint 用於 OAuth 2.0 Authorization Code Flow，避免 token 直接暴露在 redirect URL 中。',
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({
            code: z.string().min(1).describe('OAuth 流程取得的 authorization code')
          }).openapi({
            description: 'Token 交換請求'
          })
        }
      }
    }
  },
  responses: {
    200: {
      description: 'Token 交換成功',
      content: {
        'application/json': {
          schema: z.object({
            accessToken: z.string().describe('JWT access token'),
            tokenType: z.literal('Bearer'),
            expiresIn: z.number().describe('access token 剩餘有效秒數（依 JWT_EXPIRATION，未設定為 7 天）'),
            refreshToken: z.string().describe('Refresh token：與 accessToken 不同，只能用於 POST /auth/refresh，單次使用、30 天有效'),
            user: z.object({
              id: z.string().describe('用戶 ID'),
              email: z.string().describe('用戶 email'),
              name: z.string().describe('用戶名稱'),
              avatar: z.string().describe('用戶頭像 URL')
            })
          }).openapi({
            description: 'Token 交換響應'
          })
        }
      }
    },
    400: { $ref: '#/components/responses/BadRequestError' },
    401: { $ref: '#/components/responses/UnauthorizedError' },
    429: {
      description: '同一 IP 的授權碼交換超過 60 次／1 分鐘（獨立於登入、註冊及 Apple 登入額度）',
      headers: {
        'Retry-After': { description: '重試前需等待的秒數', schema: { type: 'integer' } }
      },
      content: {
        'application/json': {
          schema: z.object({
            success: z.literal(false),
            message: z.string(),
            error: z.literal('AUTH_RATE_LIMIT_EXCEEDED'),
            retryAfter: z.literal(60)
          })
        }
      }
    },
    500: { $ref: '#/components/responses/InternalServerError' }
  }
});

/**
 * POST /auth/token
 * 交換 Authorization Code 獲取 Token
 * 請求體：{ code: string }
 */
router.post('/token',
  tokenExchangeLimiter,
  authController.exchangeToken
);

// dev 環境測試登入（僅 NODE_ENV=dev／development 且 DEV_LOGIN_SECRET 已設時掛載；prod 為 404）
const devLoginRouter = createDevLoginRouter();
if (devLoginRouter) {
  router.use(devLoginRouter);
  console.log('🧪 dev-login 路由已掛載 - POST /api/v1/auth/dev-login（僅 dev 環境）');
}

export default router;