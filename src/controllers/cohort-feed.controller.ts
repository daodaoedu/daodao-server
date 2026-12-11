import type { Request, Response } from 'express';
import { asyncHandler, BadRequestError, UnauthorizedError } from '../middleware/error.middleware';
import { cohortFeedService } from '../services/cohort-feed.service';
import { createSuccessResponse } from '../utils/response-helper';
import { cohortFeedResponseSchema, cohortSnapshotFeedResponseSchema, lighthouseMcpFeedResponseSchema } from '../validators/cohort-feed.validators';
const get = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user) throw new UnauthorizedError();
  const programId = req.params.programId === undefined ? undefined : Number(req.params.programId);
  const dates = programId !== undefined && typeof req.query.from === 'string' && typeof req.query.to === 'string'
    ? { from: req.query.from, to: req.query.to, snapshot: typeof req.query.snapshot === 'string' ? req.query.snapshot : undefined }
    : undefined;
  const feed = await cohortFeedService.get(
    Number(req.params.cohortId),
    req.user.id,
    Number(req.query.limit),
    Number(req.query.offset),
    programId,
    dates
  );
  res.json(createSuccessResponse((dates ? cohortSnapshotFeedResponseSchema : cohortFeedResponseSchema).parse(feed)));
});
/** Serve only the minimized delegated feed for the fixed organization configured by the MCP router. */
const getMcp = (organizationId: number): ReturnType<typeof asyncHandler> => asyncHandler(async (req: Request, res: Response) => {
  if (!req.user) throw new UnauthorizedError();
  const { from, to, snapshot, offset, limit } = req.query;
  if (typeof from !== 'string' || typeof to !== 'string') throw new BadRequestError('請提供有效的起訖日期');
  const feed = await cohortFeedService.getMcpSnapshot(
    organizationId, Number(req.params.cohortId), req.user.id, Number(limit), Number(offset), Number(req.params.programId),
    { from, to, snapshot: typeof snapshot === 'string' ? snapshot : undefined }
  );
  res.json(createSuccessResponse(lighthouseMcpFeedResponseSchema.parse(feed)));
});
export const cohortFeedController = { get, getMcp };
