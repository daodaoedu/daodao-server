/**
 * 燈塔 MCP 管理委派（僅 dev）
 *
 * 讓帶有 lighthouse:manage 範圍的 MCP 委派憑證，以「同意授權的那位使用者」身分呼叫
 * 白名單內、限定組織 9 的燈塔管理 API。通過後仍由既有的組織成員、場次角色與各 controller
 * 檢查權限；這裡只負責換出身分並縮小可呼叫的範圍，不放寬任何既有檢查。
 *
 * 一般網站 JWT 含有「.」，委派憑證是 43 字元 base64url，兩者不會混淆。
 */

import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { ForbiddenError, UnauthorizedError } from './error.middleware';
import { lighthouseMcpGrants } from '../services/auth/lighthouse-mcp-grant.service';
import { prisma } from '../services/database/prisma.service';

export const LIGHTHOUSE_MCP_ORGANIZATION_ID = 9;
const DELEGATED_BEARER = /^Bearer ([A-Za-z0-9_-]{43})$/i;
// 最多 9 位數，避免超過 Int32 的 ID 讓 Prisma 查詢丟錯變成 500。
const ID = '([1-9][0-9]{0,8})';
const ORG = `/organizations/${LIGHTHOUSE_MCP_ORGANIZATION_ID}`;

type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
interface DelegatedRoute {
  methods: readonly Method[];
  pattern: RegExp;
  /** 路徑第一個數字參數是 programId */
  program?: boolean;
  /** 第二個數字參數是 cohortId；template-binding 表示沒有 programId */
  cohort?: 'second' | 'template-binding';
  check?: (req: Request) => boolean;
}

/** MCP 管理工具實際用到的 API；其他燈塔路由（例如移除參與者、私訊、成員管理）一律拒絕。 */
const ROUTES: readonly DelegatedRoute[] = [
  { methods: ['GET'], pattern: new RegExp(`^${ORG}$`) },
  {
    methods: ['GET'], pattern: /^\/programs$/,
    check: req => req.query.organizationId === String(LIGHTHOUSE_MCP_ORGANIZATION_ID)
  },
  {
    methods: ['POST'], pattern: /^\/programs$/,
    check: req => req.body?.organizationId === LIGHTHOUSE_MCP_ORGANIZATION_ID
  },
  { methods: ['PATCH', 'DELETE'], pattern: new RegExp(`^/programs/${ID}$`), program: true },
  { methods: ['GET', 'POST'], pattern: new RegExp(`^/programs/${ID}/cohorts$`), program: true },
  {
    methods: ['GET', 'PATCH', 'DELETE'], pattern: new RegExp(`^/programs/${ID}/cohorts/${ID}$`),
    program: true, cohort: 'second'
  },
  {
    methods: ['GET'], pattern: new RegExp(`^/programs/${ID}/cohorts/${ID}/participants$`),
    program: true, cohort: 'second'
  },
  {
    methods: ['POST'], pattern: new RegExp(`^/programs/${ID}/cohorts/${ID}/invitations$`),
    program: true, cohort: 'second'
  },
  { methods: ['GET'], pattern: new RegExp(`^${ORG}/archive$`) },
  { methods: ['DELETE'], pattern: new RegExp(`^${ORG}/archive/(programs|cohorts|templates)/${ID}$`) },
  { methods: ['GET', 'POST'], pattern: new RegExp(`^${ORG}/templates$`) },
  { methods: ['PATCH', 'DELETE'], pattern: new RegExp(`^${ORG}/templates/${ID}$`) },
  { methods: ['POST'], pattern: new RegExp(`^${ORG}/templates/${ID}/archive$`) },
  { methods: ['PUT'], pattern: new RegExp(`^${ORG}/templates/${ID}/cohorts/${ID}$`), cohort: 'template-binding' }
];

export function matchDelegatedRoute(
  method: string,
  path: string
): { route: DelegatedRoute; ids: number[] } | null {
  for (const route of ROUTES) {
    if (!route.methods.includes(method as Method)) continue;
    const match = route.pattern.exec(path);
    if (match) {
      const ids = match.slice(1).filter(value => /^[0-9]+$/.test(value)).map(Number);
      return { route, ids };
    }
  }
  return null;
}

async function targetsOrganization(route: DelegatedRoute, ids: number[]): Promise<boolean> {
  const organizationId = LIGHTHOUSE_MCP_ORGANIZATION_ID;
  if (route.cohort) {
    // 兩種路徑的第二個數字參數都是 cohortId（programs/:p/cohorts/:c、templates/:t/cohorts/:c）。
    const cohortId = ids[1];
    const programId = route.program ? ids[0] : undefined;
    const cohort = await prisma.cohorts.findFirst({
      where: {
        id: cohortId,
        ...(programId === undefined ? {} : { program_id: programId }),
        program: { organization_id: organizationId }
      },
      select: { id: true }
    });
    return cohort !== null;
  }
  if (route.program) {
    const program = await prisma.programs.findFirst({
      where: { id: ids[0], organization_id: organizationId },
      select: { id: true }
    });
    return program !== null;
  }
  return true;
}

/** 回傳 null 代表未啟用（非 dev 或缺少 secret），與 lighthouse-mcp 路由的啟用條件一致。 */
export function createLighthouseMcpDelegation(env: NodeJS.ProcessEnv = process.env): RequestHandler | null {
  const clientSecret = env.LIGHTHOUSE_MCP_CLIENT_SECRET;
  if (env.NODE_ENV !== 'dev' || !clientSecret || !/^[A-Za-z0-9_-]{43,128}$/.test(clientSecret)) return null;

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const bearer = DELEGATED_BEARER.exec(req.get('Authorization') ?? '')?.[1];
    if (!bearer) {
      next();
      return;
    }
    try {
      res.set('Cache-Control', 'no-store');
      const grant = await lighthouseMcpGrants.readGrant(bearer);
      if (!grant) throw new UnauthorizedError();
      if (!grant.scopes.includes('lighthouse:manage')) throw new ForbiddenError('此授權沒有燈塔管理權限');

      const matched = matchDelegatedRoute(req.method, req.path);
      if (!matched || (matched.route.check && !matched.route.check(req))) {
        throw new ForbiddenError('MCP 授權不能使用這個操作');
      }

      const membership = await prisma.organization_members.findFirst({
        where: {
          user_id: grant.actorId,
          organization_id: LIGHTHOUSE_MCP_ORGANIZATION_ID,
          organization: { status: 'active' },
          user: { OR: [{ is_active: true }, { is_active: null }] }
        },
        select: { id: true }
      });
      if (!membership) throw new ForbiddenError();
      if (!(await targetsOrganization(matched.route, matched.ids))) throw new ForbiddenError();

      // 只帶身分，不帶網站角色；後續 middleware 依資料庫中的組織／場次角色判斷。
      req.user = { id: grant.actorId, isTemp: false, roles: [], permissions: [] };
      req.isTemporary = false;
      req.lighthouseMcpDelegated = true;
      next();
    } catch (error) {
      next(error);
    }
  };
}
