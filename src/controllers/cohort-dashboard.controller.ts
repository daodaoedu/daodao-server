import type { Request, Response } from 'express';
import { asyncHandler, UnauthorizedError } from '../middleware/error.middleware';
import { cohortDashboardService } from '../services/cohort-dashboard.service';
import type { AuthUser } from '../types/comment.types';
import { createSuccessResponse } from '../utils/response-helper';
import { cohortDashboardQuerySchema, cohortDashboardResponseSchema, cohortParticipantsQuerySchema, cohortParticipantsResponseSchema } from '../validators/cohort-dashboard.validators';

/** 呼叫的帶領人；role 用於沿用留言可見性規則（與留言 API 相同取 roles[0]） */
const viewer = (req: Request): AuthUser => { if (!req.user) throw new UnauthorizedError(); return { id: req.user.id, role: req.user.roles?.[0] || '' }; };
const get = asyncHandler(async (req: Request, res: Response) => {
  const query = cohortDashboardQuerySchema.parse(req.query);
  res.json(createSuccessResponse(cohortDashboardResponseSchema.parse(await cohortDashboardService.get(Number(req.params.programId), Number(req.params.cohortId), viewer(req), query))));
});
const listParticipants = asyncHandler(async (req: Request, res: Response) => {
  const query = cohortParticipantsQuerySchema.parse(req.query);
  res.json(createSuccessResponse(cohortParticipantsResponseSchema.parse(await cohortDashboardService.listParticipants(Number(req.params.programId), Number(req.params.cohortId), viewer(req), query))));
});
export const cohortDashboardController = { get, listParticipants };
