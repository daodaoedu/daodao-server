/** Real transactions, write-time authorization and CASCADE deletion. Preflight and notification sink are mocked. */
import { PrismaClient, type Prisma } from '../../../generated/prisma';
import { prismaMock } from '../../../tests/utils/prisma-mock';
jest.mock('../database/prisma.service', () => ({ prisma: prismaMock }));
const notify = jest.fn().mockResolvedValue(undefined);
jest.mock('../notification-event.service', () => ({ notificationEventService: { createEvent: (...args: unknown[]): unknown => notify(...args) } }));
import { cohortMessageService } from '../cohort-message.service';
import { ConflictError } from '../../middleware/error.middleware';

const suite = process.env.RUN_MESSAGE_RECEIPT_POSTGRES === '1' ? describe : describe.skip;
suite('lighthouse deleted message idempotency with PostgreSQL', () => {
  let database: PrismaClient;
  const submissionId = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';
  const send = (key = submissionId) => cohortMessageService.sendMessage(2, 8, 42, 77, { practiceId: 31, body: 'one message', submissionId: key });
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL ?? '');
    if (url.hostname !== '127.0.0.1' || url.port !== '5576' || url.pathname !== '/cursor576_test') {
      throw new Error('Only the task-owned disposable #576 database is permitted');
    }
    database = new PrismaClient();
    await database.$executeRaw`CREATE TABLE users (id int PRIMARY KEY, nickname text, role_id int DEFAULT 1)`;
    await database.$executeRaw`INSERT INTO users (id, nickname) VALUES (42, 'coach'), (77, 'learner')`;
    await database.$executeRaw`CREATE TABLE organization (id int PRIMARY KEY, status text)`;
    await database.$executeRaw`CREATE TABLE organization_members (id int PRIMARY KEY, organization_id int, user_id int)`;
    await database.$executeRaw`CREATE TABLE programs (id int PRIMARY KEY, organization_id int, archived_at timestamptz, deleted_at timestamptz)`;
    await database.$executeRaw`CREATE TABLE cohorts (id int PRIMARY KEY, program_id int, status text, archived_at timestamptz, deleted_at timestamptz)`;
    await database.$executeRaw`CREATE TABLE practices (id int PRIMARY KEY, user_id int, cohort_id int, deleted_at timestamptz)`;
    await database.$executeRaw`CREATE TABLE cohort_enrollments (id int PRIMARY KEY, cohort_id int, user_id int, status text)`;
    await database.$executeRaw`CREATE TABLE practice_checkins (id int PRIMARY KEY, practice_id int, user_id int)`;
    await database.$executeRaw`CREATE TABLE practice_checkin_subjects (checkin_id int PRIMARY KEY, practice_id int, subject_owner_user_id int)`;
    await database.$executeRaw`CREATE TABLE comments (
      id serial PRIMARY KEY, user_id int NOT NULL REFERENCES users(id), target_type text NOT NULL,
      target_id int NOT NULL, content text NOT NULL, visibility text, parent_id int,
      created_at timestamp(6) DEFAULT now(), updated_at timestamp(6), author_role text
    )`;
    await database.$executeRaw`CREATE TABLE cohort_messages (
      id serial PRIMARY KEY, cohort_id int NOT NULL, sender_user_id int REFERENCES users(id),
      recipient_user_id int REFERENCES users(id), practice_id int, template_id int, category text,
      body text NOT NULL, sent_at timestamptz(6) DEFAULT now(), checkin_id int, original_checkin_id int,
      comment_id int REFERENCES comments(id) ON DELETE CASCADE, submission_id uuid,
      UNIQUE (sender_user_id, submission_id)
    )`;
    await database.$executeRaw`CREATE TABLE audit_logs (
      id bigserial PRIMARY KEY, admin_id int, action_type text NOT NULL,
      target_resource text NOT NULL, target_id text, new_value jsonb
    )`;
  });
  beforeEach(async () => {
    await database.$executeRaw`TRUNCATE cohort_messages, comments, audit_logs RESTART IDENTITY`;
    await database.$executeRaw`TRUNCATE organization, organization_members, programs, cohorts, practices, cohort_enrollments, practice_checkins`;
    await database.$executeRaw`INSERT INTO organization VALUES (1, 'active')`;
    await database.$executeRaw`INSERT INTO organization_members VALUES (1, 1, 42)`;
    await database.$executeRaw`INSERT INTO programs VALUES (2, 1, NULL, NULL)`;
    await database.$executeRaw`INSERT INTO cohorts VALUES (8, 2, 'published', NULL, NULL)`;
    await database.$executeRaw`INSERT INTO practices VALUES (31, 77, 8, NULL)`;
    await database.$executeRaw`INSERT INTO cohort_enrollments VALUES (1, 8, 77, 'joined')`;
    await database.$executeRaw`INSERT INTO practice_checkins VALUES (9, 31, 77)`;
    prismaMock.practice_checkins.findFirst.mockResolvedValue({ id: 9 } as never);
    prismaMock.cohorts.findFirst.mockResolvedValue({ id: 8, status: 'published', archived_at: null } as never);
    prismaMock.cohort_enrollments.findFirst.mockResolvedValue({ user: { id: 77, nickname: 'learner', contacts: null } } as never);
    prismaMock.practices.findFirst.mockResolvedValue({ id: 31, title: 'practice' } as never);
    prismaMock.$transaction.mockImplementation((callback: unknown) => database.$transaction(callback as (tx: Prisma.TransactionClient) => Promise<unknown>) as never);
    notify.mockClear();
  });
  afterAll(async () => {
    if (database) {
      await database.$executeRaw`DROP TABLE cohort_messages, comments, audit_logs, users`;
      await database.$executeRaw`DROP TABLE organization, organization_members, programs, cohorts, practices, cohort_enrollments, practice_checkins, practice_checkin_subjects`;
      await database.$disconnect();
    }
  });

  const reply = (): ReturnType<typeof cohortMessageService.sendMessage> => cohortMessageService.sendMessage(2, 8, 42, 77, {
    practiceId: 31, checkinId: 9, body: 'reply', submissionId, replyToCommentId: 99, replyToVisibility: 'public'
  });

  describe('authorization changes after a successful preflight (#639 TP-11)', () => {
    beforeEach(async () => {
      await database.$executeRaw`INSERT INTO comments (id, user_id, target_type, target_id, content, visibility)
        VALUES (99, 77, 'checkin', 9, 'original', 'public')`;
    });

    it.each<[string, () => Promise<number>, number]>([
      ['archive', (): Promise<number> => database.$executeRaw`UPDATE cohorts SET status = 'archived'`, 409],
      ['coach removal', (): Promise<number> => database.$executeRaw`DELETE FROM organization_members`, 403],
      ['suspension', (): Promise<number> => database.$executeRaw`UPDATE organization SET status = 'suspended'`, 403],
      ['learner removal', (): Promise<number> => database.$executeRaw`UPDATE cohort_enrollments SET status = 'removed'`, 404],
      ['practice deletion', (): Promise<number> => database.$executeRaw`UPDATE practices SET deleted_at = now()`, 404],
      ['check-in deletion', (): Promise<number> => database.$executeRaw`DELETE FROM practice_checkins`, 404]
    ])('rejects the stale reply after %s commits first', async (_event, change, statusCode) => {
      prismaMock.$transaction.mockImplementationOnce((callback: unknown) =>
        change().then(() => database.$transaction(callback as (tx: Prisma.TransactionClient) => Promise<unknown>)) as never
      );
      await expect(reply()).rejects.toMatchObject({ statusCode });
      expect(await database.comments.count()).toBe(1);
      expect(await database.cohort_messages.count()).toBe(0);
      expect(await database.$queryRaw`SELECT id FROM audit_logs`).toEqual([]);
      expect(notify).not.toHaveBeenCalled();
    });

    it('holds the write authorization until commit when sending wins', async () => {
      prismaMock.$transaction.mockImplementationOnce((callback: unknown) => database.$transaction(async tx => {
        const result = await (callback as (client: Prisma.TransactionClient) => Promise<unknown>)(tx);
        // A second connection cannot archive or revoke while the reply is still uncommitted.
        await expect(database.$queryRaw`SELECT id FROM cohorts FOR UPDATE NOWAIT`).rejects.toMatchObject({ meta: { code: '55P03' } });
        await expect(database.$queryRaw`SELECT id FROM organization_members FOR UPDATE NOWAIT`).rejects.toMatchObject({ meta: { code: '55P03' } });
        return result;
      }) as never);
      await expect(reply()).resolves.toMatchObject({ created: true, item: { parentId: 99 } });
      expect(await database.$executeRaw`UPDATE cohorts SET status = 'archived'`).toBe(1);
    });
  });

  it('replays an existing result, then rejects delayed retries after deletion without recreating or notifying', async () => {
    const first = await send(submissionId.toUpperCase());
    expect(first.created).toBe(true);
    expect((await send()).created).toBe(false);
    expect(notify).toHaveBeenCalledTimes(1);
    await database.comments.delete({ where: { id: first.item.commentId ?? -1 } });
    expect(await database.cohort_messages.count()).toBe(0);
    const results = await Promise.allSettled([send(), send(), send()]);
    for (const result of results) {
      expect(result.status).toBe('rejected');
      if (result.status === 'rejected') expect(result.reason).toBeInstanceOf(ConflictError);
    }
    expect(await database.comments.count()).toBe(0);
    expect(await database.cohort_messages.count()).toBe(0);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('serializes simultaneous submissions to one comment, one receipt and one notification', async () => {
    const results = await Promise.all([send(), send(), send()]);
    expect(results.filter(result => result.created)).toHaveLength(1);
    expect(new Set(results.map(result => result.item.commentId)).size).toBe(1);
    expect(await database.comments.count()).toBe(1);
    expect(await database.cohort_messages.count()).toBe(1);
    const receipts = await database.$queryRaw<Array<{ new_value: Record<string, unknown> }>>`SELECT new_value FROM audit_logs`;
    expect(receipts).toHaveLength(1);
    expect(receipts[0].new_value).toEqual(expect.objectContaining({ submissionId }));
    expect(receipts[0].new_value).not.toHaveProperty('body');
    expect(notify).toHaveBeenCalledTimes(1);
  });
});
