/** Real service + PostgreSQL regression; no mocked Prisma or lookup predicates. */
import express from 'express';
import request from 'supertest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import organizationRoutes from '../../routes/organization.routes';
import { generateToken } from '../jwt.service';
import { Client } from 'pg';
import { userService } from '../user.service';
import { globalErrorHandler, NotFoundError } from '../../middleware/error.middleware';
import { randomUUID } from 'node:crypto';
import { prisma } from '../database/prisma.service';
import { commentService } from '../comment.service';
import { deleteCheckIn } from '../practice-checkin.service';
import { listVisiblePracticeComments } from '../practice-comment-feed.service';
import { cohortMembershipService } from '../cohort-membership.service';
import { cohortMessageService } from '../cohort-message.service';

jest.mock('../notification-event.service', () => ({ notificationEventService: { createEvent: jest.fn().mockResolvedValue(undefined) } }));
jest.mock('../../queues', () => ({ enqueuePracticeEmail: jest.fn() }));

const local = (() => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgresql://invalid/invalid');
  return ['127.0.0.1', 'localhost'].includes(url.hostname) && url.pathname === '/daodao_test';
})();
const suite = describe;
const httpApp = express();
httpApp.use(express.json());
// Mount the production router, including real auth, role, lifecycle and validators.
httpApp.use('/api/v1/lighthouse', organizationRoutes);
httpApp.use(globalErrorHandler);
const httpEvidence: Array<Record<string, unknown>> = [];

suite('FR007 generic check-in comments survive hard deletion with original subject', () => {
  let users: number[] = [];
  let orgId: number;
  let programId: number;
  let cohortId: number;
  let practiceId: number;
  let checkinId: number;
  let commentIds: number[] = [];
  let extraOrganizationId: number | undefined;

  beforeAll(() => { if (!local) throw new Error('FR007 regression requires the disposable native test-local PostgreSQL database'); });

  beforeEach(async () => {
    extraOrganizationId = undefined;
    const role = await prisma.roles.findUniqueOrThrow({ where: { name: 'User' } });
    const marker = randomUUID();
    await prisma.$transaction(async tx => {
      for (let i = 0; i < 3; i += 1) {
        const user = await tx.users.create({ data: { mongo_id: randomUUID(), nickname: `FR007 ${i}`, tag_list: [], role_id: role.id } });
        users.push(user.id);
      }
      const org = await tx.organization.create({ data: { name: `FR007 ${marker}`, status: 'active' } });
      orgId = org.id;
      await tx.organization_members.create({ data: { organization_id: orgId, user_id: users[0], role: 'owner' } });
      const program = await tx.programs.create({ data: { organization_id: orgId, name: 'FR007' } });
      programId = program.id;
      const cohort = await tx.cohorts.create({ data: { program_id: programId, slug: `fr007-${marker}`, display_name: 'FR007', status: 'published', start_date: new Date('2026-01-01'), end_date: new Date('2027-12-31') } });
      cohortId = cohort.id;
      await tx.cohort_enrollments.create({ data: { cohort_id: cohortId, user_id: users[1], status: 'joined' } });
      const practice = await tx.practices.create({ data: { user_id: users[1], cohort_id: cohortId, title: 'FR007', status: 'active', privacy_status: 'public', practice_time_periods: [] } });
      practiceId = practice.id;
      const checkin = await tx.practice_checkins.create({ data: { practice_id: practiceId, user_id: users[1], checkin_date: new Date('2026-12-01'), note: 'owned regression', image_urls: [] } });
      checkinId = checkin.id;
    });
  });

  afterEach(async () => {
    // Only this test's generated rows; never shared fixtures or real dev data.
    await prisma.$executeRaw`DELETE FROM audit_logs WHERE admin_id = ANY(${users}::int[])`;
    if (cohortId) await prisma.cohort_messages.deleteMany({ where: { cohort_id: cohortId } });
    await prisma.comments.deleteMany({ where: { user_id: { in: users } } });
    if (cohortId) await prisma.cohort_enrollments.deleteMany({ where: { cohort_id: cohortId } });
    await prisma.users.deleteMany({ where: { id: { in: users } } });
    if (cohortId) await prisma.cohorts.delete({ where: { id: cohortId } });
    if (programId) await prisma.programs.delete({ where: { id: programId } });
    if (orgId) await prisma.organization.delete({ where: { id: orgId } });
    if (extraOrganizationId) await prisma.organization.delete({ where: { id: extraOrganizationId } });
    users = [];
    commentIds = [];
  });
  afterAll(async () => {
    if (process.env.FR007_HTTP_EVIDENCE_FILE) {
      const file = process.env.FR007_HTTP_EVIDENCE_FILE;
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({
        environment: 'task-owned native disposable PostgreSQL and actual Express HTTP router; not dev/Google login',
        auth: 'real test JWT signature, production authenticateAny; no req.user assignment or Prisma mock',
        responses: httpEvidence
      }, null, 2) + '\n');
    }
    await prisma.$disconnect();
  });

  const history = (actor = users[0]) => cohortMessageService.listMessages(programId, cohortId, actor, users[1], practiceId);

  it('keeps generic top-level and reply IDs, target and unavailable hint after real deleteCheckIn', async () => {
    const top = await commentService.createComment({ targetType: 'checkin', targetId: String(checkinId), content: 'generic top', visibility: 'public', userId: users[1] });
    const reply = await commentService.createComment({ targetType: 'checkin', targetId: String(checkinId), content: 'generic reply', visibility: 'public', userId: users[1], parentId: top.data.id });
    commentIds = [top.data.id, reply.data.id];
    expect(await prisma.cohort_messages.count({ where: { comment_id: { in: commentIds } } })).toBe(0);
    expect((await history()).items.map(item => item.commentId).sort()).toEqual([...commentIds].sort());
    await deleteCheckIn(checkinId, practiceId, users[1]);
    expect(await prisma.practice_checkins.findUnique({ where: { id: checkinId } })).toBeNull();
    expect(await prisma.comments.count({ where: { id: { in: commentIds } } })).toBe(2);
    const result = await history();
    expect(result.total).toBe(2);
    expect(result.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ commentId: top.data.id, practiceId, checkinId, parentId: null, source: 'checkin', targetAvailable: false }),
      expect.objectContaining({ commentId: reply.data.id, practiceId, checkinId, parentId: top.data.id, source: 'checkin', targetAvailable: false })
    ]));
  });
  it.each([false, true])('uses true check-in owner instead of practice owner for private nodes (deleted=%s)', async deleted => {
    await prisma.practice_checkins.update({ where: { id: checkinId }, data: { user_id: users[2] } });
    await prisma.organization_members.createMany({ data: users.slice(1).map(user_id => ({ organization_id: orgId, user_id, role: 'owner' })) });
    const top = await prisma.comments.create({ data: { target_type: 'checkin', target_id: checkinId, user_id: users[2], visibility: 'private', content: 'true subject owner' } });
    if (deleted) await deleteCheckIn(checkinId, practiceId, users[2]);
    expect((await history(users[1])).items).toEqual([]);
    expect((await history(users[2])).items).toEqual([expect.objectContaining({ commentId: top.id, targetAvailable: !deleted })]);
  });

  it('does not expose public replies beneath invisible private parents or another author private replies', async () => {
    const hidden = await prisma.comments.create({ data: { target_type: 'checkin', target_id: checkinId, user_id: users[2], visibility: 'private', content: 'hidden parent' } });
    await prisma.comments.create({ data: { target_type: 'checkin', target_id: checkinId, user_id: users[0], parent_id: hidden.id, visibility: 'public', content: 'public reply hidden with parent' } });
    const visible = await prisma.comments.create({ data: { target_type: 'checkin', target_id: checkinId, user_id: users[1], visibility: 'public', content: 'visible parent' } });
    await prisma.comments.create({ data: { target_type: 'checkin', target_id: checkinId, user_id: users[2], parent_id: visible.id, visibility: 'private', content: 'hidden reply' } });
    await deleteCheckIn(checkinId, practiceId, users[1]);
    expect((await history()).items).toEqual([expect.objectContaining({ commentId: visible.id, targetAvailable: false })]);
  });

  it('preserves current assigned mentor visibility and revokes it when assignment disappears', async () => {
    await prisma.users.update({ where: { id: users[0] }, data: { role_id: 4 } });
    const top = await prisma.comments.create({ data: { target_type: 'checkin', target_id: checkinId, user_id: users[2], visibility: 'private', content: 'mentor-only author' } });
    await deleteCheckIn(checkinId, practiceId, users[1]);
    expect((await history()).items).toEqual([]);
    await prisma.mentor_participants.create({ data: { mentor_id: users[0], participant_id: users[2] } });
    expect((await history()).items).toEqual([expect.objectContaining({ commentId: top.id })]);
    await prisma.mentor_participants.deleteMany({ where: { mentor_id: users[0] } });
    expect((await history()).items).toEqual([]);
  });

  it.each(['coach-removed', 'organization-suspended', 'practice-deleted', 'participant-removed'])('does not bypass current scope after %s', async change => {
    await prisma.comments.create({ data: { target_type: 'checkin', target_id: checkinId, user_id: users[1], visibility: 'public', content: 'not a scope grant' } });
    await deleteCheckIn(checkinId, practiceId, users[1]);
    expect((await history()).total).toBe(1);
    if (change === 'coach-removed') await prisma.organization_members.deleteMany({ where: { organization_id: orgId, user_id: users[0] } });
    if (change === 'organization-suspended') await prisma.organization.update({ where: { id: orgId }, data: { status: 'suspended' } });
    if (change === 'practice-deleted') await prisma.practices.update({ where: { id: practiceId }, data: { deleted_at: new Date() } });
    if (change === 'participant-removed') {
      const enrollment = await prisma.cohort_enrollments.findFirstOrThrow({ where: { cohort_id: cohortId, user_id: users[1] } });
      await cohortMembershipService.remove(programId, cohortId, enrollment.id, users[0]);
    }
    await expect(history()).rejects.toThrow();
  });

  it('does not lose comments when deletion commits between the two subject reads', async () => {
    const top = await prisma.comments.create({ data: { target_type: 'checkin', target_id: checkinId, user_id: users[1], visibility: 'public', content: 'concurrent deletion' } });
    let receiptStarted = false;
    let releaseReceipt: () => void = () => undefined;
    const receiptRead = new Promise<void>(resolve => { releaseReceipt = resolve; });
    // Actual PostgreSQL boundaries: concurrent readers can observe retained metadata
    // before deletion, while sequential readers discover the committed tombstone.
    const db = {
      practices: prisma.practices, cohort_messages: prisma.cohort_messages,
      users: prisma.users, comments: prisma.comments, mentor_participants: prisma.mentor_participants,
      practice_checkins: {
        ...prisma.practice_checkins,
        findMany: (async (args: Parameters<typeof prisma.practice_checkins.findMany>[0]) => {
          const rows = await prisma.practice_checkins.findMany(args);
          if (receiptStarted) await receiptRead;
          await deleteCheckIn(checkinId, practiceId, users[1]);
          return rows;
        }) as typeof prisma.practice_checkins.findMany
      },
      practice_checkin_subjects: {
        ...prisma.practice_checkin_subjects,
        findMany: (async (args: Parameters<typeof prisma.practice_checkin_subjects.findMany>[0]) => {
          receiptStarted = true;
          const rows = await prisma.practice_checkin_subjects.findMany(args);
          releaseReceipt();
          return rows;
        }) as typeof prisma.practice_checkin_subjects.findMany
      }
    };
    const result = await listVisiblePracticeComments(practiceId, { id: users[0] }, db);
    expect(result).toEqual([expect.objectContaining({ commentId: top.id, checkinId, targetAvailable: false })]);
    expect(await prisma.practice_checkins.count({ where: { id: checkinId } })).toBe(0);
  });

  it('retains a legacy message target after checkin FK is set null without a linked comment', async () => {
    const message = await prisma.cohort_messages.create({ data: { cohort_id: cohortId, sender_user_id: users[0], recipient_user_id: users[1], practice_id: practiceId, checkin_id: checkinId, comment_id: null, body: 'legacy checkin message', category: null } });
    expect((await history()).items).toEqual([expect.objectContaining({ messageId: message.id, checkinId, targetAvailable: true })]);
    await deleteCheckIn(checkinId, practiceId, users[1]);
    expect((await prisma.cohort_messages.findUniqueOrThrow({ where: { id: message.id } })).checkin_id).toBeNull();
    expect((await history()).items).toEqual([expect.objectContaining({ messageId: message.id, checkinId, source: 'lighthouse', targetAvailable: false })]);
    expect((await history()).items[0]).not.toHaveProperty('original_checkin_id');
    expect((await history()).items[0]).not.toHaveProperty('subject_owner_user_id');
  });

  it('does not grant stale live-owner access when authoritative deletion metadata has another owner', async () => {
    await prisma.organization_members.create({ data: { organization_id: orgId, user_id: users[1], role: 'owner' } });
    await prisma.comments.create({ data: { target_type: 'checkin', target_id: checkinId, user_id: users[2], visibility: 'private', content: 'not the stale owner' } });
    const db = {
      practices: prisma.practices, cohort_messages: prisma.cohort_messages,
      users: prisma.users, comments: prisma.comments, mentor_participants: prisma.mentor_participants,
      practice_checkin_subjects: prisma.practice_checkin_subjects,
      practice_checkins: {
        ...prisma.practice_checkins,
        findMany: (async (args: Parameters<typeof prisma.practice_checkins.findMany>[0]) => {
          const rows = await prisma.practice_checkins.findMany(args);
          // Defensive DB inconsistency scenario, not a supported product owner-change API.
          await prisma.practice_checkins.update({ where: { id: checkinId }, data: { user_id: users[2] } });
          await deleteCheckIn(checkinId, practiceId, users[2]);
          return rows;
        }) as typeof prisma.practice_checkins.findMany
      }
    };
    expect(await listVisiblePracticeComments(practiceId, { id: users[1] }, db)).toEqual([]);
    expect((await history(users[1])).items).toEqual([]);
  });

  it('returns ordinary 404 instead of 500 when actual user deletion wins the parent lock', async () => {
    const control = new Client({ connectionString: process.env.DATABASE_URL });
    await control.connect();
    const ownerId = users[1];
    const namespace = 576007;
    let removal: Promise<unknown> | undefined;
    let deletion: Promise<unknown> | undefined;
    const wait = async (label: string, sql: string, values: number[]) => {
      const deadline = Date.now() + 3500;
      while (Date.now() < deadline) {
        const result = await control.query(sql, values);
        if (result.rows.length) return Number(result.rows[0].pid);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error(`Missing actual PostgreSQL wait: ${label}`);
    };
    try {
      await control.query(`CREATE FUNCTION fr007_user_delete_gate() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(${namespace}, OLD.id); RETURN OLD; END $$`);
      await control.query(`CREATE TRIGGER fr007_user_delete_gate BEFORE DELETE ON users FOR EACH ROW WHEN (OLD.id = ${ownerId}) EXECUTE FUNCTION fr007_user_delete_gate()`);
      await control.query('SELECT pg_advisory_lock($1,$2)', [namespace, ownerId]);
      const pid = Number((await control.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
      // Both actual service callers run; the trigger only pauses the real user DELETE.
      removal = userService.deleteUser(ownerId);
      void removal.catch(() => undefined);
      const removerPid = await wait('user DELETE holding its row and waiting on test gate',
        "SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND wait_event_type='Lock'", [pid]);
      deletion = deleteCheckIn(checkinId, practiceId, ownerId);
      void deletion.catch(() => undefined);
      await wait('check-in caller waiting on user deletion',
        "SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND wait_event_type='Lock'", [removerPid]);
      await control.query('SELECT pg_advisory_unlock($1,$2)', [namespace, ownerId]);
      const [removed, deleted] = await Promise.allSettled([removal, deletion]);
      expect(removed.status).toBe('fulfilled');
      expect(deleted.status).toBe('rejected');
      if (deleted.status === 'rejected') expect(deleted.reason).toBeInstanceOf(NotFoundError);
      await expect(deleteCheckIn(checkinId, practiceId, ownerId)).rejects.toBeInstanceOf(NotFoundError);
    } finally {
      await control.query('SELECT pg_advisory_unlock($1,$2)', [namespace, ownerId]);
      await Promise.allSettled([removal, deletion]);
      await control.query('DROP TRIGGER IF EXISTS fr007_user_delete_gate ON users');
      await control.query('DROP FUNCTION IF EXISTS fr007_user_delete_gate()');
      await control.end();
    }
  });

  it('lets actual check-in deletion finish before a waiting actual user deletion', async () => {
    const control = new Client({ connectionString: process.env.DATABASE_URL });
    await control.connect();
    const ownerId = users[1];
    const namespace = 576008;
    let removal: Promise<unknown> | undefined;
    let deletion: Promise<unknown> | undefined;
    const waitForBlocker = async (blocker: number) => {
      const deadline = Date.now() + 3500;
      while (Date.now() < deadline) {
        const result = await control.query("SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND wait_event_type='Lock'", [blocker]);
        if (result.rows.length) return Number(result.rows[0].pid);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error('Missing actual PostgreSQL parent-to-child blocking order');
    };
    try {
      await control.query(`CREATE FUNCTION fr007_checkin_delete_gate() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(${namespace}, OLD.id); RETURN OLD; END $$`);
      await control.query(`CREATE TRIGGER fr007_checkin_delete_gate BEFORE DELETE ON practice_checkins FOR EACH ROW WHEN (OLD.id = ${checkinId}) EXECUTE FUNCTION fr007_checkin_delete_gate()`);
      await control.query('SELECT pg_advisory_lock($1,$2)', [namespace, checkinId]);
      const pid = Number((await control.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
      deletion = deleteCheckIn(checkinId, practiceId, ownerId);
      void deletion.catch(() => undefined);
      const deleterPid = await waitForBlocker(pid);
      removal = userService.deleteUser(ownerId);
      void removal.catch(() => undefined);
      await waitForBlocker(deleterPid);
      await control.query('SELECT pg_advisory_unlock($1,$2)', [namespace, checkinId]);
      const [deleted, removed] = await Promise.allSettled([deletion, removal]);
      expect(deleted.status).toBe('fulfilled');
      expect(removed.status).toBe('fulfilled');
      expect(await prisma.users.count({ where: { id: ownerId } })).toBe(0);
      expect(await prisma.practice_checkins.count({ where: { id: checkinId } })).toBe(0);
    } finally {
      await control.query('SELECT pg_advisory_unlock($1,$2)', [namespace, checkinId]);
      await Promise.allSettled([removal, deletion]);
      await control.query('DROP TRIGGER IF EXISTS fr007_checkin_delete_gate ON practice_checkins');
      await control.query('DROP FUNCTION IF EXISTS fr007_checkin_delete_gate()');
      await control.end();
    }
  });

  const httpMarkers = ['FR007_PRIVATE_PARENT', 'FR007_HIDDEN_PARENT_REPLY', 'FR007_PRIVATE_REPLY'];
  const seedHttpOrphan = async () => {
    const top = await prisma.comments.create({ data: { target_type: 'checkin', target_id: checkinId, user_id: users[1], visibility: 'public', content: 'FR007_PUBLIC_TOP' } });
    await prisma.comments.create({ data: { target_type: 'checkin', target_id: checkinId, user_id: users[1], parent_id: top.id, visibility: 'public', content: 'FR007_PUBLIC_REPLY' } });
    const hidden = await prisma.comments.create({ data: { target_type: 'checkin', target_id: checkinId, user_id: users[2], visibility: 'private', content: httpMarkers[0] } });
    await prisma.comments.create({ data: { target_type: 'checkin', target_id: checkinId, user_id: users[0], parent_id: hidden.id, visibility: 'public', content: httpMarkers[1] } });
    await prisma.comments.create({ data: { target_type: 'checkin', target_id: checkinId, user_id: users[2], parent_id: top.id, visibility: 'private', content: httpMarkers[2] } });
    await deleteCheckIn(checkinId, practiceId, users[1]);
  };
  const readHttp = async (caseName: string, actor?: number, targetPractice = practiceId) => {
    const path = `/api/v1/lighthouse/programs/${programId}/cohorts/${cohortId}/participants/${users[1]}/messages?practiceId=${targetPractice}`;
    let call = request(httpApp).get(path);
    if (actor !== undefined) call = call.set('Authorization', `Bearer ${generateToken({ id: actor, isTemp: false, roles: ['2'] })}`);
    const response = await call;
    httpEvidence.push({
      case: caseName, method: 'GET', path, actorId: actor ?? null, participantId: users[1],
      organizationId: orgId, cohortId, checkinId, status: response.status,
      rawBody: response.text, body: response.body,
      markerPresence: Object.fromEntries(httpMarkers.map(marker => [marker, response.text.includes(marker)])),
      internalOriginalFieldPresent: response.text.includes('original_checkin_id'),
      internalSubjectOwnerFieldPresent: response.text.includes('subject_owner_user_id')
    });
    expect(response.text).not.toContain('original_checkin_id');
    expect(response.text).not.toContain('subject_owner_user_id');
    return response;
  };

  it('HTTP same-scope coach sees only visible orphan tree through actual mounted route', async () => {
    await seedHttpOrphan();
    const response = await readHttp('same-scope-coach', users[0]);
    expect(response.status).toBe(200);
    expect(response.body.data.total).toBe(2);
    expect(response.body.data.items.map((item: { body: string }) => item.body).sort()).toEqual(['FR007_PUBLIC_REPLY', 'FR007_PUBLIC_TOP']);
    for (const item of response.body.data.items) expect(item).toEqual(expect.objectContaining({ checkinId, targetAvailable: false, source: 'checkin' }));
    for (const marker of httpMarkers) expect(response.text).not.toContain(marker);
  });

  it('HTTP true subject owner with explicit organization membership can see private orphan tree', async () => {
    await seedHttpOrphan();
    // Deliberate dual role: true target owner AND valid organization member, never a learner bypass.
    await prisma.organization_members.create({ data: { organization_id: orgId, user_id: users[1], role: 'owner' } });
    const response = await readHttp('true-subject-owner-with-org-membership', users[1]);
    expect(response.status).toBe(200);
    expect(response.body.data.total).toBe(5);
    for (const marker of httpMarkers) expect(response.text).toContain(marker);
  });

  it('HTTP current mentor assignment controls private orphan tree and revokes immediately', async () => {
    await seedHttpOrphan();
    await prisma.users.update({ where: { id: users[0] }, data: { role_id: 4 } });
    await prisma.mentor_participants.create({ data: { mentor_id: users[0], participant_id: users[2] } });
    const assigned = await readHttp('current-assigned-mentor-and-coach', users[0]);
    expect(assigned.status).toBe(200);
    expect(assigned.body.data.total).toBe(5);
    for (const marker of httpMarkers) expect(assigned.text).toContain(marker);
    await prisma.mentor_participants.deleteMany({ where: { mentor_id: users[0] } });
    const revoked = await readHttp('mentor-assignment-revoked-still-coach', users[0]);
    expect(revoked.status).toBe(200);
    expect(revoked.body.data.total).toBe(2);
    for (const marker of httpMarkers) expect(revoked.text).not.toContain(marker);
  });

  it('HTTP practice owner does not acquire another check-in owners private content', async () => {
    // Defensive mismatched subject ownership fixture, not an offered ownership-change API.
    await prisma.practice_checkins.update({ where: { id: checkinId }, data: { user_id: users[2] } });
    await prisma.organization_members.create({ data: { organization_id: orgId, user_id: users[1], role: 'owner' } });
    await prisma.comments.create({ data: { target_type: 'checkin', target_id: checkinId, user_id: users[2], visibility: 'private', content: 'FR007_PRIVATE_PARENT' } });
    await deleteCheckIn(checkinId, practiceId, users[2]);
    const response = await readHttp('practice-owner-not-true-subject-owner', users[1]);
    expect(response.status).toBe(200);
    expect(response.body.data.total).toBe(0);
    expect(response.text).not.toContain('FR007_PRIVATE_PARENT');
  });

  it.each([
    ['anonymous', 401], ['other-organization-member', 403], ['coach-membership-removed', 403],
    ['participant-removed', 404], ['participant-exited', 404], ['organization-suspended', 403], ['foreign-practice', 404]
  ] as const)('HTTP %s returns observed denial status without private content', async (scenario, expectedStatus) => {
    await seedHttpOrphan();
    let actor: number | undefined = users[0];
    let targetPractice = practiceId;
    if (scenario === 'anonymous') actor = undefined;
    if (scenario === 'other-organization-member') {
      extraOrganizationId = (await prisma.organization.create({ data: { name: `FR007 other ${randomUUID()}`, status: 'active' } })).id;
      await prisma.organization_members.create({ data: { organization_id: extraOrganizationId, user_id: users[2], role: 'owner' } });
      actor = users[2];
    }
    if (scenario === 'coach-membership-removed') await prisma.organization_members.deleteMany({ where: { organization_id: orgId, user_id: users[0] } });
    if (scenario === 'participant-removed') {
      const enrollment = await prisma.cohort_enrollments.findFirstOrThrow({ where: { cohort_id: cohortId, user_id: users[1] } });
      await cohortMembershipService.remove(programId, cohortId, enrollment.id, users[0]);
    }
    if (scenario === 'participant-exited') await cohortMembershipService.exit(cohortId, users[1]);
    if (scenario === 'organization-suspended') await prisma.organization.update({ where: { id: orgId }, data: { status: 'suspended' } });
    if (scenario === 'foreign-practice') targetPractice = (await prisma.practices.create({ data: { user_id: users[2], cohort_id: cohortId, title: 'FR007 other practice', status: 'active', practice_time_periods: [] } })).id;
    const response = await readHttp(scenario, actor, targetPractice);
    expect(response.status).toBe(expectedStatus);
    expect(response.body.success).toBe(false);
    for (const marker of [...httpMarkers, 'FR007_PUBLIC_TOP', 'FR007_PUBLIC_REPLY']) expect(response.text).not.toContain(marker);
  });

});
