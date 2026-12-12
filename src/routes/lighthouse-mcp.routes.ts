import { createHash, timingSafeEqual } from 'node:crypto';
import { Router, type Request } from 'express';
import { z } from 'zod';
import type { Prisma } from '../../generated/prisma';
import { registry } from '../config/openapi-registry';
import { cohortFeedController } from '../controllers/cohort-feed.controller';
import { authenticateJWT } from '../middleware/auth';
import { enforceCohortContentLifecycle } from '../middleware/cohort-content-lifecycle.middleware';
import { asyncHandler, ForbiddenError, UnauthorizedError } from '../middleware/error.middleware';
import { validate } from '../middleware/validation.middleware';
import { LIGHTHOUSE_MCP_SCOPES, lighthouseMcpGrants } from '../services/auth/lighthouse-mcp-grant.service';
import { prisma } from '../services/database/prisma.service';
import { createSuccessResponse } from '../utils/response-helper';
import { apiSuccessResponseSchema } from '../validators/api-response.validators';
import { lighthouseMcpFeedQuerySchema, lighthouseMcpFeedResponseSchema } from '../validators/cohort-feed.validators';
import { cohortParamsSchema } from '../validators/cohort.validators';

const RESOURCE_PATH = '/api/v1/lighthouse-mcp';
const DEV_PRODUCT_ORIGIN = 'https://app-dev.daodao.so';
const ORGANIZATION_ID = 9;
const transactionIdSchema = z.string().regex(/^[A-Za-z0-9_-]{32,128}$/);
const credentialSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const scopesSchema = z.array(z.enum(LIGHTHOUSE_MCP_SCOPES)).min(1).max(LIGHTHOUSE_MCP_SCOPES.length)
  .refine(scopes => new Set(scopes).size === scopes.length, '授權範圍不可重複')
  .refine(scopes => scopes.includes('checkins:read'), '授權範圍必須包含 checkins:read');
const consentSchema = z.object({ transactionId: transactionIdSchema, scopes: scopesSchema.optional() }).strict();
const exchangeSchema = z.object({ transactionId: transactionIdSchema, code: credentialSchema }).strict();

const internal = {
  tags: ['Lighthouse Feed'],
  'x-internal': true,
  security: [{ bearerAuth: [] }]
};
const authErrors = {
  400: { $ref: '#/components/responses/BadRequestError' },
  401: { $ref: '#/components/responses/UnauthorizedError' },
  403: { $ref: '#/components/responses/ForbiddenError' }
};

registry.registerPath({
  ...internal, method: 'post', path: `${RESOURCE_PATH}/consent`, summary: '授權燈塔 MCP 存取（dev；預設唯讀，可選管理範圍）',
  request: { body: { required: true, content: { 'application/json': { schema: consentSchema } } } },
  responses: {
    200: { description: '一次性授權碼', content: { 'application/json': { schema: apiSuccessResponseSchema(z.object({ code: credentialSchema })) } } },
    ...authErrors
  }
});
registry.registerPath({
  ...internal, security: [], method: 'post', path: `${RESOURCE_PATH}/grants`, summary: '換發燈塔 MCP 唯讀憑證（dev）',
  request: {
    headers: z.object({ 'x-lighthouse-mcp-client-secret': z.string().min(1) }),
    body: { required: true, content: { 'application/json': { schema: exchangeSchema } } }
  },
  responses: {
    200: { description: '短效唯讀憑證', content: { 'application/json': { schema: apiSuccessResponseSchema(z.object({
      subject: z.string(), accessToken: credentialSchema, expiresAt: z.number().int().positive(),
      scopes: z.array(z.enum(LIGHTHOUSE_MCP_SCOPES))
    })) } } },
    ...authErrors
  }
});
registry.registerPath({
  ...internal, method: 'post', path: `${RESOURCE_PATH}/revoke`, summary: '撤銷單一燈塔 MCP 唯讀憑證（dev）',
  responses: { 204: { description: '已撤銷' }, ...authErrors }
});
const revokeAllSchema = z.object({}).strict();
registry.registerPath({
  ...internal, method: 'post', path: `${RESOURCE_PATH}/revoke-all`, summary: '撤銷本人的燈塔 MCP 授權（dev）',
  request: { body: { required: true, content: { 'application/json': { schema: revokeAllSchema } } } },
  responses: { 204: { description: '已撤銷' }, ...authErrors }
});
registry.registerPath({
  ...internal, method: 'get', path: `${RESOURCE_PATH}/programs/{programId}/cohorts/{cohortId}/feed`,
  summary: '以唯讀憑證讀取教練場次動態快照（dev）',
  request: { params: cohortParamsSchema, query: lighthouseMcpFeedQuerySchema },
  responses: {
    200: { description: '場次動態快照', content: { 'application/json': { schema: apiSuccessResponseSchema(lighthouseMcpFeedResponseSchema) } } },
    409: { description: '分頁來源變更，須重新查詢' },
    410: { description: '已超過內容保留期限' },
    ...authErrors
  }
});

const extractCredential = (req: Request): string => {
  const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.get('Authorization') ?? '')?.[1];
  if (!bearer) throw new UnauthorizedError();
  return bearer;
};

const authenticatedBrowserActor = (req: Request): number => {
  if (req.get('Origin') !== DEV_PRODUCT_ORIGIN) throw new ForbiddenError();
  if (!req.user || req.user.isTemp) throw new UnauthorizedError();
  return req.user.id;
};

const activeMember = (actorId: number): Prisma.organization_membersWhereInput => ({
  user_id: actorId,
  user: { OR: [{ is_active: true }, { is_active: null }] }
});

export function createLighthouseMcpRouter(env: NodeJS.ProcessEnv = process.env): Router | null {
  const clientSecret = env.LIGHTHOUSE_MCP_CLIENT_SECRET;
  if (env.NODE_ENV !== 'dev' || !clientSecret || !/^[A-Za-z0-9_-]{43,128}$/.test(clientSecret)) return null;
  const expectedSecretHash = createHash('sha256').update(clientSecret).digest();
  const router = Router();

  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  router.post('/consent', validate(consentSchema), authenticateJWT, asyncHandler(async (req, res) => {
    const actorId = authenticatedBrowserActor(req);
    const membership = await prisma.organization_members.findFirst({
      where: {
        ...activeMember(actorId),
        organization_id: ORGANIZATION_ID,
        organization: { status: 'active' }
      },
      select: { id: true }
    });
    if (!membership) throw new ForbiddenError();
    const code = await lighthouseMcpGrants.consent(actorId, req.body.transactionId, req.body.scopes);
    res.json(createSuccessResponse({ code }));
  }));

  router.post('/grants', validate(exchangeSchema), asyncHandler(async (req, res) => {
    const supplied = req.get('x-lighthouse-mcp-client-secret');
    if (!supplied || !timingSafeEqual(expectedSecretHash, createHash('sha256').update(supplied).digest())) {
      throw new UnauthorizedError();
    }
    const grant = await lighthouseMcpGrants.exchange(req.body.code, req.body.transactionId);
    if (!grant) throw new UnauthorizedError();
    res.json(createSuccessResponse(grant));
  }));

  router.post('/revoke', asyncHandler(async (req, res) => {
    await lighthouseMcpGrants.revoke(extractCredential(req));
    res.sendStatus(204);
  }));

  router.post('/revoke-all', validate(revokeAllSchema), authenticateJWT, asyncHandler(async (req, res) => {
    await lighthouseMcpGrants.revokeAll(authenticatedBrowserActor(req));
    res.sendStatus(204);
  }));

  router.get('/programs/:programId/cohorts/:cohortId/feed',
    validate(cohortParamsSchema, 'params'),
    validate(lighthouseMcpFeedQuerySchema, 'query'),
    asyncHandler(async (req, _res, next) => {
      const actorId = await lighthouseMcpGrants.readActor(extractCredential(req));
      if (actorId === null) throw new UnauthorizedError();
      const cohort = await prisma.cohorts.findFirst({
        where: {
          id: Number(req.params.cohortId),
          program_id: Number(req.params.programId),
          deleted_at: null,
          program: {
            deleted_at: null,
            kind: 'lighthouse',
            organization_id: ORGANIZATION_ID,
            organization: { status: 'active', organization_members: { some: activeMember(actorId) } }
          }
        },
        select: { id: true }
      });
      if (!cohort) throw new ForbiddenError();
      req.user = { id: actorId };
      next();
    }),
    enforceCohortContentLifecycle,
    cohortFeedController.getMcp(ORGANIZATION_ID)
  );

  return router;
}

// Keep a stable router mount while leaving the endpoints absent outside configured dev.
export default createLighthouseMcpRouter() ?? Router();
