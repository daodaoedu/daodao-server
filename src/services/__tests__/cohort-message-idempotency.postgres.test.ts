/** Real transactions/CASCADE deletion; only authorization and the notification sink are mocked. */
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
    await database.$executeRaw`CREATE TABLE users (id int PRIMARY KEY, nickname text)`;
    await database.$executeRaw`INSERT INTO users VALUES (42, 'coach'), (77, 'learner')`;
    await database.$executeRaw`CREATE TABLE comments (
      id serial PRIMARY KEY, user_id int NOT NULL REFERENCES users(id), target_type text NOT NULL,
      target_id int NOT NULL, content text NOT NULL, visibility text, parent_id int,
      created_at timestamp(6) DEFAULT now(), updated_at timestamp(6), author_role text
    )`;
    await database.$executeRaw`CREATE TABLE cohort_messages (
      id serial PRIMARY KEY, cohort_id int NOT NULL, sender_user_id int REFERENCES users(id),
      recipient_user_id int REFERENCES users(id), practice_id int, template_id int, category text,
      body text NOT NULL, sent_at timestamptz(6) DEFAULT now(), checkin_id int,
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
    prismaMock.cohorts.findFirst.mockResolvedValue({ id: 8, status: 'published', archived_at: null } as never);
    prismaMock.cohort_enrollments.findFirst.mockResolvedValue({ user: { id: 77, nickname: 'learner', contacts: null } } as never);
    prismaMock.practices.findFirst.mockResolvedValue({ id: 31, title: 'practice' } as never);
    prismaMock.$transaction.mockImplementation((callback: unknown) => database.$transaction(callback as (tx: Prisma.TransactionClient) => Promise<unknown>) as never);
    notify.mockClear();
  });
  afterAll(async () => {
    if (database) {
      await database.$executeRaw`DROP TABLE cohort_messages, comments, audit_logs, users`;
      await database.$disconnect();
    }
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
