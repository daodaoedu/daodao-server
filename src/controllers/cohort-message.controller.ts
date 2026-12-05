import type { Request, Response } from 'express';
import { asyncHandler, UnauthorizedError } from '../middleware/error.middleware';
import { cohortMessageService } from '../services/cohort-message.service';
import { createSuccessResponse } from '../utils/response-helper';
import {
  cohortParticipantCheckinsQuerySchema, cohortParticipantCheckinsResponseSchema, cohortParticipantMessagesQuerySchema,
  cohortParticipantMessagesResponseSchema, practiceCommentFeedItemSchema, type SendCohortMessageInput
} from '../validators/cohort-message.validators';

const actor = (req: Request): number => { if (!req.user) throw new UnauthorizedError(); return req.user.id; };
const num = (req: Request, key: string): number => Number(req.params[key]);

/** 打卡紀錄（分頁） */
const listCheckins = asyncHandler(async (req: Request, res: Response) => {
  const query = cohortParticipantCheckinsQuerySchema.parse(req.query);
  res.json(createSuccessResponse(cohortParticipantCheckinsResponseSchema.parse(await cohortMessageService.listCheckins(num(req, 'programId'), num(req, 'cohortId'), actor(req), num(req, 'userId'), num(req, 'practiceId'), query))));
});
/** 某實踐的整合留言紀錄 */
const listMessages = asyncHandler(async (req: Request, res: Response) => {
  const query = cohortParticipantMessagesQuerySchema.parse(req.query);
  res.json(createSuccessResponse(cohortParticipantMessagesResponseSchema.parse(await cohortMessageService.listMessages(num(req, 'programId'), num(req, 'cohortId'), actor(req), num(req, 'userId'), query.practiceId))));
});
/** 送出留言：新建 201、同 submissionId 重放 200 */
const sendMessage = asyncHandler(async (req: Request, res: Response) => {
  const outcome = await cohortMessageService.sendMessage(num(req, 'programId'), num(req, 'cohortId'), actor(req), num(req, 'userId'), req.body as SendCohortMessageInput);
  res.status(outcome.created ? 201 : 200).json(createSuccessResponse(practiceCommentFeedItemSchema.parse(outcome.item)));
});
export const cohortMessageController = { listCheckins, listMessages, sendMessage };
