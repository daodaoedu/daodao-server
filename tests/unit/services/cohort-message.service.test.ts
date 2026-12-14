import { prismaMock, setupTransactionMock } from '@tests/utils/prisma-mock';
jest.mock('@/services/database/prisma.service', () => ({ prisma: prismaMock }));
const createEvent = jest.fn().mockResolvedValue(undefined);
jest.mock('@/services/notification-event.service', () => ({ notificationEventService: { createEvent: (...args: unknown[]): unknown => createEvent(...args) } }));
import { cohortMessageService } from '@/services/cohort-message.service';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '@/middleware/error.middleware';

const SUBMISSION = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';
const cohort = { id: 8, display_name: '2026 春季共學期', status: 'published', archived_at: null };
const enrollment = { user: { id: 77, nickname: '小島', contacts: { photo_url: 'a.png' } } };
const practice = { id: 31, external_id: '3f2b1c4e-8a9d-4e5f-9b6a-1c2d3e4f5a6b', title: '自訂', start_date: null, end_date: null, practice_templates: { title: '每天寫下一件小事' } };
const createdComment = (targetType: string, targetId: number, content = '加油') => ({
  id: 500, user_id: 42, target_type: targetType, target_id: targetId, visibility: 'private', parent_id: null,
  content, created_at: new Date('2026-07-22T00:00:00Z'), author_role: 'coach', users: { nickname: '帶領人' }
});
const givenCoachParticipantPractice = (): void => {
  prismaMock.cohorts.findFirst.mockResolvedValue(cohort as never);
  prismaMock.$queryRaw.mockImplementation((query) => {
    const sql = 'sql' in query ? query.sql : query.join(' ');
    return Promise.resolve(sql.includes('FOR SHARE') ? [cohort] : []) as never;
  });
  prismaMock.cohort_enrollments.findFirst.mockResolvedValue(enrollment as never);
  prismaMock.practices.findFirst.mockResolvedValue(practice as never);
};

describe('cohortMessageService', () => {
  beforeEach(() => { setupTransactionMock(); createEvent.mockClear(); });

  describe('listCheckins', () => {
    const rows = [3, 2, 1].map(id => ({ id, checkin_date: new Date('2026-02-24T00:00:00Z'), mood: 'good', note: `n${id}`, image_urls: [], created_at: new Date(`2026-02-2${id}T10:00:00Z`) }));

    it('returns a page plus nextCursor when more check-ins exist, and null on the last page', async () => {
      givenCoachParticipantPractice();
      prismaMock.practice_checkins.count.mockResolvedValue(3);
      prismaMock.$queryRaw.mockResolvedValueOnce(rows);
      const first = await cohortMessageService.listCheckins(2, 8, 42, 77, 31, { limit: 2 });
      expect(first.total).toBe(3);
      expect(first.items.map(i => i.id)).toEqual([3, 2]);
      expect(first.items[0]).toEqual({ id: 3, checkinDate: rows[0].checkin_date, createdAt: rows[0].created_at, note: 'n3', mood: 'good', imageUrls: [] });
      expect(first.nextCursor).toEqual(expect.any(String));
      expect(first.practice).toEqual(expect.objectContaining({ externalId: practice.external_id, title: '每天寫下一件小事' }));

      prismaMock.practice_checkins.findFirst.mockResolvedValueOnce({ id: 2 } as never);
      prismaMock.$queryRaw.mockResolvedValueOnce([rows[2]]);
      const second = await cohortMessageService.listCheckins(2, 8, 42, 77, 31, { limit: 2, cursor: first.nextCursor ?? undefined });
      expect(second.items.map(i => i.id)).toEqual([1]);
      expect(second.nextCursor).toBeNull();
    });

    it('rejects a malformed cursor', async () => {
      givenCoachParticipantPractice();
      await expect(cohortMessageService.listCheckins(2, 8, 42, 77, 31, { cursor: 'not-a-cursor' })).rejects.toBeInstanceOf(BadRequestError);
    });

    it('404s when the practice does not belong to that participant in this cohort', async () => {
      givenCoachParticipantPractice();
      prismaMock.practices.findFirst.mockResolvedValue(null);
      await expect(cohortMessageService.listCheckins(2, 8, 42, 77, 999)).rejects.toBeInstanceOf(NotFoundError);
    });
  });

  describe('listMessages', () => {
    it('refuses non-coaches and unknown participants', async () => {
      prismaMock.cohorts.findFirst.mockResolvedValue(null);
      await expect(cohortMessageService.listMessages(2, 8, 42, 77, 31)).rejects.toBeInstanceOf(ForbiddenError);
      prismaMock.cohorts.findFirst.mockResolvedValue(cohort as never);
      prismaMock.cohort_enrollments.findFirst.mockResolvedValue(null);
      await expect(cohortMessageService.listMessages(2, 8, 42, 77, 31)).rejects.toBeInstanceOf(NotFoundError);
    });

    it('404s for a practice that is not this participant’s practice in this cohort', async () => {
      givenCoachParticipantPractice();
      prismaMock.practices.findFirst.mockResolvedValue(null);
      await expect(cohortMessageService.listMessages(2, 8, 42, 77, 32)).rejects.toBeInstanceOf(NotFoundError);
    });

    it('returns only the requested practice’s visible feed', async () => {
      givenCoachParticipantPractice();
      prismaMock.practices.findMany.mockResolvedValue([{ id: 31, user_id: 77 }] as never);
      prismaMock.practice_checkins.findMany.mockResolvedValue([] as never);
      prismaMock.cohort_messages.findMany.mockResolvedValue([] as never);
      prismaMock.comments.findMany.mockResolvedValue([createdComment('practice', 31, '你好'), createdComment('practice', 32, '別的實踐')].map((c, i) => ({ ...c, id: 600 + i, visibility: 'public' })) as never);
      const result = await cohortMessageService.listMessages(2, 8, 42, 77, 31);
      expect(result).toEqual(expect.objectContaining({ practiceId: 31, total: 1 }));
      expect(result.items[0]).toEqual(expect.objectContaining({ id: 'c:600', body: '你好', source: 'practice' }));
    });
  });

  describe('sendMessage', () => {
    describe('reply to a visible thread', () => {
      const send = (id = 501, visibility: 'private' | 'public' = 'private') =>
        cohortMessageService.sendMessage(2, 8, 42, 77, {
          practiceId: 31, body: '加油', submissionId: SUBMISSION, replyToCommentId: id, replyToVisibility: visibility
        });

      beforeEach(() => {
        givenCoachParticipantPractice();
        prismaMock.practices.findMany.mockResolvedValue([{ id: 31, user_id: 77 }] as never);
        prismaMock.practice_checkins.findMany.mockResolvedValue([] as never);
        prismaMock.cohort_messages.findMany.mockResolvedValue([] as never);
        prismaMock.cohort_messages.findFirst.mockResolvedValue(null);
        const root = { ...createdComment('practice', 31), visibility: 'public', user_id: 77 };
        prismaMock.comments.findMany.mockResolvedValue([
          root,
          { ...createdComment('practice', 31), id: 501, parent_id: 500 },
          { ...createdComment('practice', 31), id: 502, user_id: 89 },
        ] as never);
        prismaMock.comments.create.mockResolvedValue({ ...createdComment('practice', 31), id: 503, parent_id: 500 } as never);
        prismaMock.cohort_messages.create.mockResolvedValue({ id: 70 } as never);
      });

      it.each([[500, 'public'], [501, 'private']] as const)('replies to %s under the original comment with the selected visibility', async (id, visibility) => {
        const result = await send(id, visibility);
        expect(prismaMock.comments.create).toHaveBeenCalledWith(expect.objectContaining({
          data: expect.objectContaining({ target_type: 'practice', target_id: 31, parent_id: 500, visibility })
        }));
        expect(result.item.parentId).toBe(500);
        expect(createEvent).toHaveBeenCalledTimes(1);
      });

      it('preserves the owner and root author notifications for a public reply by a third person', async () => {
        prismaMock.comments.findMany.mockResolvedValue([
          { ...createdComment('practice', 31), visibility: 'public', user_id: 89 },
        ] as never);
        prismaMock.comments.create.mockResolvedValue({
          ...createdComment('practice', 31), visibility: 'public', id: 503, parent_id: 500
        } as never);
        await send(500, 'public');
        expect(createEvent).toHaveBeenCalledTimes(2);
        expect(createEvent).toHaveBeenCalledWith(expect.objectContaining({
          type: 'Comment', actorId: 42, recipientId: 77, entityType: 'comment', entityId: 503
        }));
        expect(createEvent).toHaveBeenCalledWith(expect.objectContaining({
          type: 'CommentReply', actorId: 42, recipientId: 89, entityType: 'comment', entityId: 503,
          payload: expect.objectContaining({ parent_comment_id: 500, content: '加油' })
        }));
      });

      it('does not forward a private reply to another coach who wrote the public root', async () => {
        prismaMock.comments.findMany.mockResolvedValue([
          { ...createdComment('practice', 31), visibility: 'public', user_id: 89 },
          { ...createdComment('practice', 31), id: 501, parent_id: 500 },
        ] as never);
        await send();
        expect(createEvent).toHaveBeenCalledTimes(1);
        expect(createEvent).toHaveBeenCalledWith(expect.objectContaining({
          type: 'Comment', recipientId: 77, entityType: 'comment', entityId: 503
        }));
      });

      it.each([502, 999])('rejects invisible or missing comment %s without side effects', async id => {
        await expect(send(id)).rejects.toBeInstanceOf(NotFoundError);
        expect(prismaMock.comments.create).not.toHaveBeenCalled();
        expect(createEvent).not.toHaveBeenCalled();
      });

      it('rejects visibility changes before writing', async () => {
        await expect(send(500)).rejects.toBeInstanceOf(ConflictError);
        expect(prismaMock.comments.create).not.toHaveBeenCalled();
      });

      it('rejects another target and preserves a check-in when replying to a linked private comment', async () => {
        prismaMock.practice_checkins.findFirst.mockResolvedValue({ id: 9 } as never);
        prismaMock.practice_checkins.findMany.mockResolvedValue([{ id: 9, practice_id: 31, user_id: 77 }] as never);
        prismaMock.comments.findMany.mockResolvedValue([{ ...createdComment('checkin', 9), user_id: 43 }] as never);
        prismaMock.cohort_messages.findMany.mockResolvedValue([
          { id: 85, practice_id: 31, checkin_id: 9, recipient_user_id: 77, comment_id: 500 }
        ] as never);
        await expect(send(500)).rejects.toBeInstanceOf(NotFoundError);
        expect(prismaMock.comments.create).not.toHaveBeenCalled();
        await cohortMessageService.sendMessage(2, 8, 42, 77, {
          practiceId: 31, checkinId: 9, body: '加油', submissionId: SUBMISSION, replyToCommentId: 500
        });
        expect(prismaMock.comments.create).toHaveBeenCalledWith(expect.objectContaining({
          data: expect.objectContaining({ target_type: 'checkin', target_id: 9, parent_id: 500, visibility: 'private' })
        }));
      });

      it('blocks a reply after archiving or loss of coach access', async () => {
        prismaMock.cohorts.findFirst.mockResolvedValueOnce({ ...cohort, status: 'archived' } as never).mockResolvedValueOnce(null);
        await expect(send()).rejects.toBeInstanceOf(ConflictError);
        await expect(send()).rejects.toBeInstanceOf(ForbiddenError);
        expect(prismaMock.comments.create).not.toHaveBeenCalled();
        expect(createEvent).not.toHaveBeenCalled();
      });

      it('replays the same reply only for the identical selected node, without duplicate notifications', async () => {
        prismaMock.cohort_messages.findFirst.mockResolvedValue({
          ...existing('加油'), comment_id: 503, comment: { ...createdComment('practice', 31), id: 503, parent_id: 500 }
        } as never);
        prismaMock.$queryRaw.mockResolvedValue([{ selected: '501' }]);
        await expect(send()).resolves.toMatchObject({ created: false, item: { parentId: 500, visibility: 'private' } });
        await expect(send(500, 'public')).rejects.toBeInstanceOf(ConflictError);
        expect(prismaMock.comments.create).not.toHaveBeenCalled();
        expect(createEvent).not.toHaveBeenCalled();
      });

      it('does not replay a top-level submission as a reply', async () => {
        prismaMock.cohort_messages.findFirst.mockResolvedValue(existing('加油') as never);
        await expect(send()).rejects.toBeInstanceOf(ConflictError);
        expect(createEvent).not.toHaveBeenCalled();
      });
    });

    it('404s without writing anything when the check-in does not belong to the practice', async () => {
      givenCoachParticipantPractice();
      prismaMock.practice_checkins.findFirst.mockResolvedValue(null);
      await expect(cohortMessageService.sendMessage(2, 8, 42, 77, { practiceId: 31, checkinId: 999, body: '加油', submissionId: SUBMISSION })).rejects.toBeInstanceOf(NotFoundError);
      expect(prismaMock.comments.create).not.toHaveBeenCalled();
      expect(prismaMock.cohort_messages.create).not.toHaveBeenCalled();
      expect(createEvent).not.toHaveBeenCalled();
    });

    it('without checkinId creates a private coach comment on the practice, links the message, audits and notifies once', async () => {
      givenCoachParticipantPractice();
      prismaMock.cohort_messages.findFirst.mockResolvedValue(null);
      prismaMock.comments.create.mockResolvedValue(createdComment('practice', 31) as never);
      prismaMock.cohort_messages.create.mockResolvedValue({ id: 70 } as never);
      const outcome = await cohortMessageService.sendMessage(2, 8, 42, 77, { practiceId: 31, body: '加油', submissionId: SUBMISSION });
      expect(outcome.created).toBe(true);
      expect(outcome.item).toEqual(expect.objectContaining({ id: 'c:500', commentId: 500, messageId: 70, source: 'lighthouse', practiceId: 31, checkinId: null, authorRole: 'coach', body: '加油' }));
      expect(prismaMock.comments.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ target_type: 'practice', target_id: 31, user_id: 42, visibility: 'private', author_role: 'coach' })
      }));
      expect(prismaMock.cohort_messages.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ comment_id: 500, checkin_id: null, submission_id: SUBMISSION, category: null, recipient_user_id: 77 })
      }));
      expect(prismaMock.$executeRaw.mock.calls.flat()).toEqual(expect.arrayContaining(['lighthouse.cohort_message_sent', '8']));
      expect(createEvent).toHaveBeenCalledTimes(1);
      const payload = (createEvent.mock.calls[0][0] as { payload: { message: string; entity_external_id: string } }).payload;
      expect(payload.message).toContain('給你留言');
      expect(payload.message).not.toMatch(/鼓勵|慶祝/);
      expect(payload.entity_external_id).toBe(practice.external_id);
    });

    it('with checkinId targets that check-in', async () => {
      givenCoachParticipantPractice();
      prismaMock.practice_checkins.findFirst.mockResolvedValue({ id: 9 } as never);
      prismaMock.cohort_messages.findFirst.mockResolvedValue(null);
      prismaMock.comments.create.mockResolvedValue(createdComment('checkin', 9) as never);
      prismaMock.cohort_messages.create.mockResolvedValue({ id: 71 } as never);
      const outcome = await cohortMessageService.sendMessage(2, 8, 42, 77, { practiceId: 31, checkinId: 9, body: '加油', submissionId: SUBMISSION });
      expect(outcome.item).toEqual(expect.objectContaining({ checkinId: 9, practiceId: 31 }));
      expect(prismaMock.comments.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ target_type: 'checkin', target_id: 9 }) }));
    });

    const existing = (body: string) => ({
      id: 70, cohort_id: 8, recipient_user_id: 77, practice_id: 31, checkin_id: null, comment_id: 500, sender_user_id: 42, body,
      sent_at: new Date('2026-07-22T00:00:00Z'), sender: { nickname: '帶領人' }, comment: createdComment('practice', 31, body)
    });

    it('replays the same submission with the same content: same item, no new rows, no second notification', async () => {
      givenCoachParticipantPractice();
      prismaMock.cohort_messages.findFirst.mockResolvedValue(existing('加油') as never);
      const outcome = await cohortMessageService.sendMessage(2, 8, 42, 77, { practiceId: 31, body: '加油', submissionId: SUBMISSION });
      expect(outcome.created).toBe(false);
      expect(outcome.item).toEqual(expect.objectContaining({ id: 'c:500', messageId: 70 }));
      expect(prismaMock.comments.create).not.toHaveBeenCalled();
      expect(createEvent).not.toHaveBeenCalled();
    });

    it('409s when the same submission is reused with different content', async () => {
      givenCoachParticipantPractice();
      prismaMock.cohort_messages.findFirst.mockResolvedValue(existing('加油') as never);
      await expect(cohortMessageService.sendMessage(2, 8, 42, 77, { practiceId: 31, body: '不同內容', submissionId: SUBMISSION })).rejects.toBeInstanceOf(ConflictError);
      expect(prismaMock.comments.create).not.toHaveBeenCalled();
    });

    it('a concurrent duplicate (unique violation) is re-read and returned as a replay without notifying again', async () => {
      givenCoachParticipantPractice();
      prismaMock.cohort_messages.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(existing('加油') as never);
      prismaMock.comments.create.mockResolvedValue(createdComment('practice', 31) as never);
      prismaMock.cohort_messages.create.mockRejectedValueOnce(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }));
      const outcome = await cohortMessageService.sendMessage(2, 8, 42, 77, { practiceId: 31, body: '加油', submissionId: SUBMISSION });
      expect(outcome).toEqual(expect.objectContaining({ created: false }));
      expect(createEvent).not.toHaveBeenCalled();
    });

    it('409s on an archived cohort', async () => {
      givenCoachParticipantPractice();
      prismaMock.cohorts.findFirst.mockResolvedValue({ ...cohort, archived_at: new Date('2026-07-01T00:00:00Z') } as never);
      await expect(cohortMessageService.sendMessage(2, 8, 42, 77, { practiceId: 31, body: '加油', submissionId: SUBMISSION })).rejects.toBeInstanceOf(ConflictError);
      expect(prismaMock.comments.create).not.toHaveBeenCalled();
    });

    it('409s when the cohort status is archived even if archived_at was not recorded (TP-034)', async () => {
      givenCoachParticipantPractice();
      prismaMock.cohorts.findFirst.mockResolvedValue({ ...cohort, status: 'archived', archived_at: null } as never);
      await expect(cohortMessageService.sendMessage(2, 8, 42, 77, { practiceId: 31, body: '加油', submissionId: SUBMISSION })).rejects.toBeInstanceOf(ConflictError);
      expect(prismaMock.comments.create).not.toHaveBeenCalled();
      expect(prismaMock.cohort_messages.create).not.toHaveBeenCalled();
    });
  });
});
