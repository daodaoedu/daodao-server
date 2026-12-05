/** Opt-in regression: pagination uses real PostgreSQL; access preconditions are mocked. */
import { PrismaClient } from '../../../generated/prisma';
import { prismaMock } from '../../../tests/utils/prisma-mock';
jest.mock('../database/prisma.service', () => ({ prisma: prismaMock }));
jest.mock('../notification-event.service', () => ({ notificationEventService: { createEvent: jest.fn() } }));
import { cohortMessageService } from '../cohort-message.service';
import { BadRequestError } from '../../middleware/error.middleware';

const suite = process.env.RUN_CHECKIN_CURSOR_POSTGRES === '1' ? describe : describe.skip;
suite('cohort check-in history PostgreSQL pagination', () => {
  let database: PrismaClient;
  beforeAll(async () => {
    const target = new URL(process.env.DATABASE_URL ?? '');
    if (target.hostname !== '127.0.0.1' || target.port !== '5576' || target.pathname !== '/cursor576_test') {
      throw new Error('Only the task-owned disposable #576 cursor database is permitted');
    }
    database = new PrismaClient();
    await database.$executeRaw`CREATE TABLE practice_checkins (
      id integer PRIMARY KEY, practice_id integer NOT NULL, checkin_date date NOT NULL,
      mood text, note text, image_urls text[] NOT NULL DEFAULT '{}', created_at timestamptz(6)
    )`;
    await database.$executeRaw`INSERT INTO practice_checkins (id, practice_id, checkin_date, created_at) VALUES
      (7, 31, '2026-11-07', '2026-12-01T12:00:00.123900Z'),
      (6, 31, '2026-11-06', '2026-12-01T12:00:00.123800Z'),
      (5, 31, '2026-11-05', '2026-12-01T12:00:00.123800Z'),
      (4, 31, '2026-11-04', '2026-12-01T12:00:00.122000Z'),
      (3, 31, '2026-11-03', NULL), (2, 31, '2026-11-02', NULL),
      (99, 32, '2026-11-01', '2026-12-01T12:00:00.123850Z')`;
  });
  beforeEach(() => {
    prismaMock.cohorts.findFirst.mockResolvedValue({ id: 8 } as never);
    prismaMock.cohort_enrollments.findFirst.mockResolvedValue({ user: { id: 77, nickname: 'fixture', contacts: null } } as never);
    prismaMock.practices.findFirst.mockResolvedValue({ id: 31, title: 'fixture' } as never);
    prismaMock.practice_checkins.count.mockImplementation(args => database.practice_checkins.count(args));
    prismaMock.practice_checkins.findFirst.mockImplementation(args => database.practice_checkins.findFirst(args));
    prismaMock.$queryRaw.mockImplementation(query => database.$queryRaw(query));
  });
  afterAll(async () => {
    if (database) {
      await database.$executeRaw`DROP TABLE practice_checkins`;
      await database.$disconnect();
    }
  });

  it.each([1, 2, 3])('returns every check-in exactly once with page size %i, including tied timestamps and null dates', async limit => {
    const ids: number[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const result = await cohortMessageService.listCheckins(2, 8, 42, 77, 31, { limit, cursor });
      expect(result.total).toBe(6);
      ids.push(...result.items.map(item => item.id));
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }
    expect(ids).toEqual([7, 6, 5, 4, 3, 2]);
  });

  it.each([99, 123456, 2147483648, 1e30])('rejects a cursor outside this practice or no longer present (%i)', async id => {
    const cursor = Buffer.from(JSON.stringify({ id, createdAt: '2026-12-01T12:00:00.123Z' })).toString('base64url');
    await expect(cohortMessageService.listCheckins(2, 8, 42, 77, 31, { cursor })).rejects.toBeInstanceOf(BadRequestError);
  });

  it('takes the boundary from the stored row even when the client changes its timestamp', async () => {
    const cursor = Buffer.from(JSON.stringify({ id: 7, createdAt: null })).toString('base64url');
    const result = await cohortMessageService.listCheckins(2, 8, 42, 77, 31, { limit: 2, cursor });
    expect(result.items.map(item => item.id)).toEqual([6, 5]);
  });

  it('rejects a previously issued cursor after its boundary check-in is deleted', async () => {
    const first = await cohortMessageService.listCheckins(2, 8, 42, 77, 31, { limit: 1 });
    expect(first.nextCursor).toEqual(expect.any(String));
    await database.$executeRaw`DELETE FROM practice_checkins WHERE id = 7`;
    await expect(cohortMessageService.listCheckins(2, 8, 42, 77, 31, { cursor: first.nextCursor ?? undefined }))
      .rejects.toBeInstanceOf(BadRequestError);
  });
});
