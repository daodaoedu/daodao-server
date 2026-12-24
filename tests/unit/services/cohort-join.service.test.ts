import { prismaMock, setupTransactionMock } from '@tests/utils/prisma-mock';
jest.mock('@/services/database/prisma.service', () => ({ prisma: prismaMock }));
const createEvent = jest.fn().mockResolvedValue(undefined);
jest.mock('@/services/notification-event.service', () => ({
  notificationEventService: { createEvent: (...args: unknown[]): unknown => createEvent(...args) }
}));
const enqueueEmail = jest.fn().mockResolvedValue('job-1');
jest.mock('@/queues/email.queue', () => ({
  enqueueEmail: (...args: unknown[]): unknown => enqueueEmail(...args)
}));
import { cohortJoinService } from '@/services/cohort-join.service';
import { ConflictError } from '@/middleware/error.middleware';
import { invalidateTemplateCache } from '@/services/email/template-resolver.service';

const token = '123e4567-e89b-12d3-a456-426614174000';
const cohort = { id: 8, program_id: 3, display_name: '夏季期', start_date: new Date('2026-07-01'), end_date: new Date('2026-08-31'), join_deadline: null, capacity: 2, invite_message: '一起行動', status: 'published', join_paused: false, cohort_sessions: [], interaction_modes: [], fee_type: 'free', signup_method: 'island_form', program: { organization_id: 5, organization: { name: '島島', bio: '社群', external_link: 'https://example.com' } } };

describe('cohortJoinService', () => {
  beforeEach(() => {
    createEvent.mockClear();
    enqueueEmail.mockReset().mockResolvedValue('job-1');
    invalidateTemplateCache();
    prismaMock.email_templates.findUnique.mockResolvedValue(null);
    setupTransactionMock();
    prismaMock.cohort_templates.findMany.mockResolvedValue([]);
    prismaMock.cohort_enrollments.findMany.mockResolvedValue([]);
  });

  it('uses end_date as the default join deadline and returns the visibility notice', async () => {
    prismaMock.cohorts.findUnique.mockResolvedValue(cohort as never);
    prismaMock.cohort_enrollments.count.mockResolvedValue(0);
    const info = await cohortJoinService.getJoinInfo(token, new Date('2026-08-30T12:00:00Z'));
    expect(info.canJoin).toBe(true);
    expect(info.visibilityNotice).toContain('教練與同期學員可見');
    expect(info.organization.name).toBe('島島');
  });

  it('keeps the meeting address out of the signup preview', async () => {
    prismaMock.cohorts.findUnique.mockResolvedValue({ ...cohort, location: 'Members-only venue' } as never);
    prismaMock.cohort_enrollments.count.mockResolvedValue(0);
    const info = await cohortJoinService.getJoinInfo(token, new Date('2026-08-30T12:00:00Z'));
    expect(info).toMatchObject({ canJoin: true, location: null });
  });

  it('blocks the public join link while joining is paused but still lets invited users in', async () => {
    prismaMock.cohorts.findUnique.mockResolvedValue({ ...cohort, join_paused: true } as never);
    prismaMock.cohort_enrollments.count.mockResolvedValue(0);
    const info = await cohortJoinService.getJoinInfo(token, new Date('2026-08-30T12:00:00Z'));
    expect(info).toEqual(expect.objectContaining({ canJoin: false, unavailableReason: 'paused' }));
    await expect(cohortJoinService.join(token, 7, true, new Date('2026-08-30T12:00:00Z'))).rejects.toBeInstanceOf(ConflictError);

    prismaMock.cohorts.findUnique.mockResolvedValue(null);
    prismaMock.cohort_enrollments.findUnique.mockResolvedValue({ id: 55, user_id: null, status: 'invited', cohort: { ...cohort, join_paused: true } } as never);
    const invited = await cohortJoinService.getJoinInfo(token, new Date('2026-08-30T12:00:00Z'));
    expect(invited.canJoin).toBe(true);
  });

  it('returns both reasons when the deadline has passed and the join link is paused', async () => {
    prismaMock.cohorts.findUnique.mockResolvedValue({ ...cohort, join_deadline: new Date('2026-08-01'), join_paused: true } as never);
    prismaMock.cohort_enrollments.count.mockResolvedValue(0);
    const info = await cohortJoinService.getJoinInfo(token, new Date('2026-08-30T12:00:00Z'));
    expect(info).toEqual(expect.objectContaining({ canJoin: false, unavailableReason: 'expired', unavailableReasons: ['expired', 'paused'] }));
  });

  it('rejects joining after the deadline', async () => {
    prismaMock.cohorts.findUnique.mockResolvedValue(cohort as never);
    prismaMock.cohort_enrollments.count.mockResolvedValue(0);
    await expect(cohortJoinService.join(token, 42, true, new Date('2026-09-01T00:00:00Z'))).rejects.toBeInstanceOf(ConflictError);
  });

  it('locks capacity and creates a joined enrollment idempotently by cohort/email', async () => {
    prismaMock.cohorts.findUnique.mockResolvedValue(cohort as never);
    prismaMock.cohort_enrollments.count.mockResolvedValue(0);
    prismaMock.users.findUnique.mockResolvedValue({ contacts: { email: 'User@Example.com' } } as never);
    prismaMock.$queryRaw.mockResolvedValue([{ id: 8, capacity: 2 }] as never);
    prismaMock.cohort_enrollments.upsert.mockResolvedValue({ id: 99, cohort_id: 8, status: 'joined' } as never);
    const result = await cohortJoinService.join(token, 42, true, new Date('2026-08-01T00:00:00Z'));
    expect(result).toEqual({ enrollmentId: 99, cohortId: 8, status: 'joined' });
    expect(prismaMock.cohort_enrollments.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { cohort_id_email: { cohort_id: 8, email: 'user@example.com' } },
      create: expect.objectContaining({ status: 'joined', role: 'member', user_id: 42 })
    }));
  });

  it('does not overwrite joined_at or emit another transition when a public link is retried by the same joined account', async () => {
    prismaMock.cohorts.findUnique.mockResolvedValue(cohort as never);
    prismaMock.cohort_enrollments.count.mockResolvedValue(0);
    prismaMock.users.findUnique.mockResolvedValue({ contacts: { email: 'user@example.com' } } as never);
    prismaMock.$queryRaw.mockResolvedValue([{ id: 8, capacity: 2 }] as never);
    prismaMock.cohort_enrollments.findUnique.mockResolvedValue({ id:99,cohort_id:8,user_id:42,status:'joined' } as never);
    prismaMock.cohort_enrollments.upsert.mockResolvedValue({ id:99,cohort_id:8,status:'joined' } as never);
    await expect(cohortJoinService.join(token,42,true,new Date('2026-08-02T00:00:00Z'))).resolves.toEqual({enrollmentId:99,cohortId:8,status:'joined'});
    expect(prismaMock.cohort_enrollments.upsert).not.toHaveBeenCalled();
    expect(prismaMock.$executeRaw).not.toHaveBeenCalled();
    expect(createEvent).not.toHaveBeenCalled();
  });

  describe('personal invitation email soft match (daodao#619)', () => {
    const joinedAt = new Date('2026-08-01T00:00:00Z');
    const arrangeInvitation = (invitedEmail: string | null, accountEmail: string | null) => {
      prismaMock.cohorts.findUnique.mockResolvedValue(null);
      prismaMock.cohort_enrollments.findUnique
        .mockResolvedValueOnce({ id: 99, user_id: null, status: 'invited', email: invitedEmail, cohort } as never)
        .mockResolvedValueOnce({ id: 99, cohort_id: 8, user_id: null, status: 'invited' } as never);
      prismaMock.cohort_enrollments.count.mockResolvedValue(0);
      prismaMock.users.findUnique.mockResolvedValue({ nickname: '小島', contacts: accountEmail === null ? null : { email: accountEmail } } as never);
      prismaMock.$queryRaw.mockResolvedValue([{ id: 8, capacity: 2 }] as never);
      prismaMock.cohort_enrollments.update.mockResolvedValue({ id: 99, cohort_id: 8, status: 'joined' } as never);
      // 名單與移除權限只屬於組織成員：79 是本期帶領人 enrollment 但不是組織成員，開不了名單，不該收到要他去名單確認的通知
      prismaMock.cohort_enrollments.findMany.mockResolvedValue([{ user_id: 77 }, { user_id: 79 }] as never);
      prismaMock.organization_members.findMany.mockResolvedValue([{ user_id: 77 }, { user_id: 78 }] as never);
    };
    const mismatchEvents = () => createEvent.mock.calls.map(([event]) => event as Record<string, unknown>)
      .filter(event => event.type === 'CohortInviteEmailMismatch');

    it('still binds the invited seat when the account email differs, records the mismatch and notifies the organization members who can open the roster', async () => {
      arrangeInvitation('invited@example.com', 'someone-else@example.com');

      await expect(cohortJoinService.join(token, 42, true, joinedAt)).resolves.toEqual({ enrollmentId: 99, cohortId: 8, status: 'joined' });

      expect(prismaMock.cohort_enrollments.update).toHaveBeenCalledWith({
        where: { id: 99 },
        data: { user_id: 42, status: 'joined', joined_at: joinedAt, exited_at: null, email_mismatch_at: joinedAt },
        select: { id: true, cohort_id: true, status: true }
      });
      expect(prismaMock.cohort_enrollments.upsert).not.toHaveBeenCalled();
      const events = mismatchEvents();
      expect(events.map(event => event.recipientId)).toEqual([77, 78]);
      expect(prismaMock.organization_members.findMany).toHaveBeenCalledWith({ where: { organization_id: 5 }, select: { user_id: true } });
      for (const event of events) {
        expect(event).toEqual(expect.objectContaining({ actorId: 42, entityType: 'cohort', entityId: 8, priority: 'P1' }));
        expect(event.payload).toEqual(expect.objectContaining({
          cohortName: '夏季期',
          enrollmentId: 99,
          url: '/lighthouse/programs/3/cohorts/8/roster',
          message: '「小島」用個人邀請連結加入「夏季期」，但帳號信箱與受邀信箱不同，請到名單確認是否為本人。'
        }));
        expect(JSON.stringify(event.payload)).not.toContain('someone-else@example.com');
      }
    });

    describe('notice to the invited address (daodao#619 follow-up)', () => {
      it('queues exactly one notice to the invited address naming the cohort, organization and joiner nickname, never the joiner email', async () => {
        arrangeInvitation('invited@example.com', 'someone-else@example.com');

        await cohortJoinService.join(token, 42, true, joinedAt);

        expect(enqueueEmail).toHaveBeenCalledTimes(1);
        const job = enqueueEmail.mock.calls[0]?.[0] as { to: string; subject: string; html: string; emailType: string; replyTo?: string };
        expect(job.to).toBe('invited@example.com');
        expect(job.emailType).toBe('cohort_invite_claimed');
        expect(job.replyTo).toBeUndefined();
        expect(job.subject).toContain('夏季期');
        expect(job.html).toContain('夏季期');
        expect(job.html).toContain('島島');
        expect(job.html).toContain('小島');
        expect(`${job.subject}${job.html}`).not.toContain('someone-else@example.com');
      });

      it('fills the admin-managed template variables when the template exists in the database', async () => {
        arrangeInvitation('invited@example.com', 'someone-else@example.com');
        prismaMock.email_templates.findUnique.mockResolvedValue({
          slug: 'cohort-invite-claimed', is_active: true, preheader: null,
          subject: '主旨 {{cohortName}}', body: '<p>[{{organizationName}}][{{cohortName}}][{{joinerName}}]</p>'
        } as never);

        await cohortJoinService.join(token, 42, true, joinedAt);

        expect(prismaMock.email_templates.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { slug: 'cohort-invite-claimed' } }));
        const job = enqueueEmail.mock.calls[0]?.[0] as { subject: string; html: string };
        expect(job.subject).toBe('主旨 夏季期');
        expect(job.html).toContain('[島島][夏季期][小島]');
      });

      it('does not mail the invited address when the account email matches the invitation', async () => {
        arrangeInvitation(' Invited@Example.COM ', 'invited@example.com');

        await cohortJoinService.join(token, 42, true, joinedAt);

        expect(enqueueEmail).not.toHaveBeenCalled();
      });

      it('does not mail anyone for a shareable-link join', async () => {
        prismaMock.cohorts.findUnique.mockResolvedValue(cohort as never);
        prismaMock.cohort_enrollments.count.mockResolvedValue(0);
        prismaMock.users.findUnique.mockResolvedValue({ nickname: '小島', contacts: { email: 'walk-in@example.com' } } as never);
        prismaMock.$queryRaw.mockResolvedValue([{ id: 8, capacity: 2 }] as never);
        prismaMock.cohort_enrollments.upsert.mockResolvedValue({ id: 100, cohort_id: 8, status: 'joined' } as never);

        await cohortJoinService.join(token, 42, true, joinedAt);

        expect(enqueueEmail).not.toHaveBeenCalled();
      });

      it('sends nothing when the template is switched off in admin, and the join and organizer notifications still go through', async () => {
        arrangeInvitation('invited@example.com', 'someone-else@example.com');
        prismaMock.email_templates.findUnique.mockResolvedValue({
          slug: 'cohort-invite-claimed', is_active: false, preheader: null, subject: '主旨', body: '<p>x</p>'
        } as never);

        await expect(cohortJoinService.join(token, 42, true, joinedAt)).resolves.toEqual({ enrollmentId: 99, cohortId: 8, status: 'joined' });

        expect(enqueueEmail).not.toHaveBeenCalled();
        expect(mismatchEvents()).toHaveLength(2);
      });

      it('keeps the join successful and still notifies organizers when queueing the mail fails', async () => {
        arrangeInvitation('invited@example.com', 'someone-else@example.com');
        enqueueEmail.mockRejectedValue(new Error('redis down'));
        const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

        await expect(cohortJoinService.join(token, 42, true, joinedAt)).resolves.toEqual({ enrollmentId: 99, cohortId: 8, status: 'joined' });

        expect(mismatchEvents()).toHaveLength(2);
        consoleError.mockRestore();
      });
    });

    it('treats addresses that differ only by case or surrounding spaces as the same person', async () => {
      arrangeInvitation(' Invited@Example.COM ', 'invited@example.com');

      await cohortJoinService.join(token, 42, true, joinedAt);

      expect(prismaMock.cohort_enrollments.update).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ user_id: 42, status: 'joined', email_mismatch_at: null })
      }));
      expect(mismatchEvents()).toHaveLength(0);
      expect(createEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'CohortJoined', recipientId: 77 }));
    });

    it('flags the seat when the account has no email to compare against the invitation', async () => {
      arrangeInvitation('invited@example.com', null);

      await expect(cohortJoinService.join(token, 42, true, joinedAt)).resolves.toEqual({ enrollmentId: 99, cohortId: 8, status: 'joined' });

      expect(prismaMock.cohort_enrollments.update).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ email_mismatch_at: joinedAt })
      }));
      expect(mismatchEvents()).toHaveLength(2);
    });

    it('does not flag an invitation slot that has no invited email', async () => {
      arrangeInvitation(null, 'anyone@example.com');

      await cohortJoinService.join(token, 42, true, joinedAt);

      expect(prismaMock.cohort_enrollments.update).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ email_mismatch_at: null })
      }));
      expect(mismatchEvents()).toHaveLength(0);
    });

    it('leaves the shareable cohort link unaffected: no mismatch flag and no mismatch notification', async () => {
      prismaMock.cohorts.findUnique.mockResolvedValue(cohort as never);
      prismaMock.cohort_enrollments.count.mockResolvedValue(0);
      prismaMock.users.findUnique.mockResolvedValue({ nickname: '小島', contacts: { email: 'Walk-In@Example.com' } } as never);
      prismaMock.$queryRaw.mockResolvedValue([{ id: 8, capacity: 2 }] as never);
      prismaMock.cohort_enrollments.upsert.mockResolvedValue({ id: 100, cohort_id: 8, status: 'joined' } as never);
      prismaMock.cohort_enrollments.findMany.mockResolvedValue([{ user_id: 77 }] as never);

      await expect(cohortJoinService.join(token, 42, true, joinedAt)).resolves.toEqual({ enrollmentId: 100, cohortId: 8, status: 'joined' });

      const upsertArgs = prismaMock.cohort_enrollments.upsert.mock.calls[0]?.[0];
      expect(upsertArgs?.where).toEqual({ cohort_id_email: { cohort_id: 8, email: 'walk-in@example.com' } });
      expect(upsertArgs?.create).not.toHaveProperty('email_mismatch_at');
      expect((upsertArgs?.update as Record<string, unknown>).email_mismatch_at ?? null).toBeNull();
      expect(prismaMock.cohort_enrollments.update).not.toHaveBeenCalled();
      expect(mismatchEvents()).toHaveLength(0);
      expect(createEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'CohortJoined', recipientId: 77 }));
    });

    it('still returns the successful join when looking up who to notify fails', async () => {
      arrangeInvitation('invited@example.com', 'someone-else@example.com');
      prismaMock.organization_members.findMany.mockRejectedValue(new Error('db unavailable'));
      const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

      await expect(cohortJoinService.join(token, 42, true, joinedAt)).resolves.toEqual({ enrollmentId: 99, cohortId: 8, status: 'joined' });

      expect(prismaMock.cohort_enrollments.update).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ email_mismatch_at: joinedAt })
      }));
      expect(mismatchEvents()).toHaveLength(0);
      expect(enqueueEmail).toHaveBeenCalledTimes(1);
      consoleError.mockRestore();
    });

    it('does not repeat the mismatch notification when the same account retries an accepted invitation', async () => {
      prismaMock.cohorts.findUnique.mockResolvedValue(null);
      prismaMock.cohort_enrollments.findUnique
        .mockResolvedValueOnce({ id: 99, user_id: 42, status: 'joined', email: 'invited@example.com', cohort } as never)
        .mockResolvedValueOnce({ id: 99, cohort_id: 8, user_id: 42, status: 'joined' } as never);
      prismaMock.cohort_enrollments.count.mockResolvedValue(1);
      prismaMock.users.findUnique.mockResolvedValue({ nickname: '小島', contacts: { email: 'someone-else@example.com' } } as never);
      prismaMock.$queryRaw.mockResolvedValue([{ id: 8, capacity: 2 }] as never);

      await cohortJoinService.join(token, 42, true, joinedAt);

      expect(prismaMock.cohort_enrollments.update).not.toHaveBeenCalled();
      expect(createEvent).not.toHaveBeenCalled();
      expect(enqueueEmail).not.toHaveBeenCalled();
    });
  });

  it('keeps the enrollment identity while persisting a new joined_at for an exited then reinvited member', async () => {
    prismaMock.cohorts.findUnique.mockResolvedValue(null);
    prismaMock.cohort_enrollments.findUnique
      .mockResolvedValueOnce({ id:99,user_id:42,status:'invited',cohort } as never)
      .mockResolvedValueOnce({ id:99,cohort_id:8,user_id:42,status:'invited' } as never);
    prismaMock.cohort_enrollments.count.mockResolvedValue(0);
    prismaMock.$queryRaw.mockResolvedValue([{id:8,capacity:2}] as never);
    prismaMock.cohort_enrollments.update.mockResolvedValue({id:99,cohort_id:8,status:'joined'} as never);
    const rejoinedAt=new Date('2026-08-20T00:00:00Z');
    await expect(cohortJoinService.join(token,42,true,rejoinedAt)).resolves.toEqual({enrollmentId:99,cohortId:8,status:'joined'});
    expect(prismaMock.cohort_enrollments.update).toHaveBeenCalledWith(expect.objectContaining({where:{id:99},data:expect.objectContaining({status:'joined',joined_at:rejoinedAt,exited_at:null})}));
    expect(prismaMock.$executeRaw.mock.calls.flat()).toContain('lighthouse.cohort_activation_joined');
  });

  it('does not emit another join-confirmation event when the same account retries an accepted invitation', async () => {
    prismaMock.cohorts.findUnique.mockResolvedValue(null);
    prismaMock.cohort_enrollments.findUnique
      .mockResolvedValueOnce({ id: 99, user_id: 42, status: 'joined', cohort } as never)
      .mockResolvedValueOnce({ id: 99, cohort_id: 8, user_id: 42, status: 'joined' } as never);
    prismaMock.cohort_enrollments.count.mockResolvedValue(1);
    prismaMock.$queryRaw.mockResolvedValue([{ id: 8, capacity: 2 }] as never);

    await expect(cohortJoinService.join(token, 42, true, new Date('2026-08-01T00:00:00Z')))
      .resolves.toEqual({ enrollmentId: 99, cohortId: 8, status: 'joined' });

    expect(prismaMock.cohort_enrollments.update).not.toHaveBeenCalled();
    expect(prismaMock.cohort_enrollments.findMany).not.toHaveBeenCalled();
    expect(createEvent).not.toHaveBeenCalled();
  });

  it('creates a deduplicated P1 join-confirmation event for each coach enrolled in this cohort', async () => {
    prismaMock.cohorts.findUnique.mockResolvedValue(cohort as never);
    prismaMock.cohort_enrollments.count.mockResolvedValue(0);
    prismaMock.users.findUnique.mockResolvedValue({ contacts: { email: 'user@example.com' } } as never);
    prismaMock.$queryRaw.mockResolvedValue([{ id: 8, capacity: 2 }] as never);
    prismaMock.cohort_enrollments.upsert.mockResolvedValue({ id: 99, cohort_id: 8, status: 'joined' } as never);
    prismaMock.cohort_enrollments.findMany.mockResolvedValue([{ user_id: 77 }] as never);

    await cohortJoinService.join(token, 42, true, new Date('2026-08-01T00:00:00Z'));
    expect(createEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: 'CohortJoined', actorId: 42, recipientId: 77, entityType: 'cohort', entityId: 8, priority: 'P1'
    }));
    expect(prismaMock.cohort_enrollments.findMany).toHaveBeenCalledWith({
      where: { cohort_id: 8, status: 'joined', role: { in: ['owner', 'assistant'] }, user_id: { not: null } },
      select: { user_id: true }
    });
    expect(prismaMock.organization_members.findMany).not.toHaveBeenCalled();
  });

  it('rechecks capacity inside the transaction and rejects a full cohort', async () => {
    prismaMock.cohorts.findUnique.mockResolvedValue(cohort as never);
    prismaMock.cohort_enrollments.count.mockResolvedValueOnce(1).mockResolvedValueOnce(2);
    prismaMock.users.findUnique.mockResolvedValue({ contacts: { email: 'user@example.com' } } as never);
    prismaMock.$queryRaw.mockResolvedValue([{ id: 8, capacity: 2 }] as never);
    await expect(cohortJoinService.join(token, 42, true, new Date('2026-08-01T00:00:00Z'))).rejects.toBeInstanceOf(ConflictError);
    expect(prismaMock.cohort_enrollments.upsert).not.toHaveBeenCalled();
  });

  it('returns the joined learner home with cohort-scoped drafts', async () => {
    prismaMock.cohort_enrollments.findFirst.mockResolvedValue({ id: 99, export_opt_in: true, cohort } as never);
    prismaMock.practices.findMany.mockResolvedValue([{ id: 900, external_id: '123e4567-e89b-12d3-a456-426614174000', title: '每日反思', practice_action: '寫一段', status: 'draft', creation_source: 'cohort_template', start_date: new Date('2026-07-01'), end_date: new Date('2026-07-30'), progress_percentage: 40, theme_color: '#FCDD84' }] as never);
    prismaMock.practice_checkins.groupBy.mockResolvedValue([{ practice_id: 900, _count: { id: 3 }, _max: { checkin_date: new Date('2026-07-20') } }] as never);
    const result = await cohortJoinService.getMemberHome(8, 42);
    expect(result.practices).toEqual([expect.objectContaining({ title: '每日反思', status: 'draft', creationSource: 'cohort_template' })]);
    expect(prismaMock.practices.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { cohort_id: 8, user_id: 42, deleted_at: null } }));
  });

  it('carries the fields the practice card needs so the cohort page can reuse it', async () => {
    prismaMock.cohort_enrollments.findFirst.mockResolvedValue({ id: 99, export_opt_in: true, cohort: { ...cohort, program: { organization: { name: '島島', bio: '社群', external_link: null } } } } as never);
    prismaMock.practices.findMany.mockResolvedValue([{ id: 900, external_id: '123e4567-e89b-12d3-a456-426614174000', title: '每日反思', practice_action: '寫一段', status: 'active', creation_source: 'cohort_template', start_date: new Date('2026-07-01'), end_date: new Date('2026-07-30'), progress_percentage: 40, theme_color: '#FCDD84' }] as never);
    prismaMock.practice_checkins.groupBy.mockResolvedValue([{ practice_id: 900, _count: { id: 3 }, _max: { checkin_date: new Date('2026-07-20') } }] as never);
    const result = await cohortJoinService.getMemberHome(8, 42);
    expect(result.practices[0]).toEqual(expect.objectContaining({
      startDate: new Date('2026-07-01'),
      endDate: new Date('2026-07-30'),
      progressPercentage: 40,
      checkInCount: 3,
      lastCheckinAt: new Date('2026-07-20'),
      themeColor: '#FCDD84'
    }));
  });

  it('falls back to zero counts when a practice has no check-in yet', async () => {
    prismaMock.cohort_enrollments.findFirst.mockResolvedValue({ id: 99, export_opt_in: false, cohort: { ...cohort, program: { organization: { name: '島島', bio: null, external_link: null } } } } as never);
    prismaMock.practices.findMany.mockResolvedValue([{ id: 901, external_id: '223e4567-e89b-12d3-a456-426614174000', title: '晨間閱讀', practice_action: null, status: 'draft', creation_source: 'cohort_template', start_date: null, end_date: null, progress_percentage: null, theme_color: null }] as never);
    prismaMock.practice_checkins.groupBy.mockResolvedValue([] as never);
    const result = await cohortJoinService.getMemberHome(8, 42);
    expect(result.practices[0]).toEqual(expect.objectContaining({ checkInCount: 0, lastCheckinAt: null, themeColor: null }));
  });
});
