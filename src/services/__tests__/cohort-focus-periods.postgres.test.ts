/** Real PostgreSQL eligibility; authorization, comment counts and diagnostic sink are isolated. */
import { PrismaClient } from '../../../generated/prisma';
import { prismaMock } from '../../../tests/utils/prisma-mock';
jest.mock('../database/prisma.service', () => ({ prisma: prismaMock }));
jest.mock('../practice-comment-feed.service', () => ({ listVisiblePracticeCommentsBatch: async () => new Map() }));
const warn = jest.fn();
jest.mock('../logging/logger.service', () => ({ loggerService: { warn: (...args: unknown[]): unknown => warn(...args) } }));
import { cohortFocusService } from '../cohort-focus.service';

const suite = process.env.RUN_FOCUS_PERIOD_POSTGRES === '1' ? describe : describe.skip;
suite('focus practice status and period eligibility with PostgreSQL', () => {
  let db: PrismaClient;
  const get = () => cohortFocusService.get(2, 8, 42, new Date('2026-12-08T00:00:00Z'));
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL ?? '');
    if (url.hostname !== '127.0.0.1' || url.port !== '5576' || url.pathname !== '/cursor576_test') throw new Error('Only the #576 disposable database is permitted');
    db = new PrismaClient();
    await db.$executeRaw`CREATE TABLE contacts (id int PRIMARY KEY, photo_url text)`;
    await db.$executeRaw`CREATE TABLE users (id int PRIMARY KEY, nickname text, contact_id int)`;
    await db.$executeRaw`CREATE TABLE practice_templates (id int PRIMARY KEY, title text)`;
    await db.$executeRaw`CREATE TABLE cohort_enrollments (id int PRIMARY KEY, cohort_id int, user_id int, status text)`;
    await db.$executeRaw`CREATE TABLE practices (id int PRIMARY KEY, user_id int, cohort_id int, deleted_at timestamptz, status text, title text, template_id int, start_date date, end_date date)`;
    await db.$executeRaw`CREATE TABLE practice_checkins (id int PRIMARY KEY, practice_id int, created_at timestamptz, checkin_date date)`;
    await db.$executeRaw`INSERT INTO users VALUES (77, 'learner', NULL)`;
    await db.$executeRaw`INSERT INTO cohort_enrollments VALUES (1, 8, 77, 'joined')`;
  });
  beforeEach(async () => {
    await db.$executeRaw`TRUNCATE practices, practice_checkins`;
    await db.$executeRaw`INSERT INTO practices (id,user_id,cohort_id,status,title,start_date,end_date) VALUES
      (31,77,8,'active','valid','2026-11-01','2026-12-31'),
      (32,77,8,'completed','completed early','2026-11-01','2026-12-31'),
      (33,77,8,'not_started','not started','2026-11-01','2026-12-31'),
      (34,77,8,'active','control','2026-11-01','2026-12-31')`;
    await db.$executeRaw`INSERT INTO practice_checkins SELECT id,id,'2026-12-01T00:00:00Z','2026-12-01' FROM practices`;
    prismaMock.cohorts.findFirst.mockResolvedValue({ id: 8, status: 'published', archived_at: null, program: { organization: { timezone: 'Asia/Taipei' } } } as never);
    prismaMock.practices.findMany.mockImplementation(args => db.practices.findMany(args));
    prismaMock.practice_checkins.findMany.mockImplementation(args => db.practice_checkins.findMany(args));
    warn.mockClear();
  });
  afterAll(async () => {
    if (db) {
      await db.$executeRaw`DROP TABLE practices, practice_checkins, cohort_enrollments, practice_templates, users, contacts`;
      await db.$disconnect();
    }
  });

  it('lists only active practices even if a completed/not-started practice has current dates and check-ins', async () => {
    expect((await get()).items.map(item => item.practiceId).sort()).toEqual([31, 34]);
  });

  it.each([[null, '2026-12-31'], ['2026-11-01', null], ['2026-12-31', '2026-11-01']])(
    'excludes and diagnoses invalid dates (%s, %s) while retaining valid practices', async (start, end) => {
      await db.$executeRaw`UPDATE practices SET start_date=${start}::date,end_date=${end}::date WHERE id=31`;
      expect((await get()).items.map(item => item.practiceId)).toEqual([34]);
      expect(warn).toHaveBeenCalledWith(expect.any(String), { cohortId: 8, practiceIds: [31] });
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/learner|completed early|control/);
    });
});
