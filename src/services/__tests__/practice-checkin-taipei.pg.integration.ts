// #556: run via test:local with jest.pg.config.js, once per process timezone.
import { randomUUID } from 'node:crypto';
import { prisma } from '../database/prisma.service';
import { createCheckIn, getCheckInStats, getMonthlyCheckInCalendar } from '../practice-checkin.service';
import { computeCohortMetrics } from '../cohort-stat.service';

jest.mock('@/queues', () => ({ enqueuePracticeEmail: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../encouragement.service', () => ({ getRandomEncouragement: async () => ({ data: { message: '繼續加油' } }) }));

describe('Taipei check-in calendar (#556)', () => {
  let userId: number;
  let cohortId: number;

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL ?? '');
    if (url.hostname !== '127.0.0.1' || url.pathname !== '/daodao_test') throw new Error('Only run on disposable test:local PostgreSQL');
    const role = await prisma.roles.findFirstOrThrow();
    const name = randomUUID();
    const user = await prisma.users.create({ data: { role_id: role.id, nickname: name, mongo_id: name, tag_list: [] } });
    userId = user.id;
    const org = await prisma.organization.create({ data: { name, status: 'active' } });
    const program = await prisma.programs.create({ data: { organization_id: org.id, name, kind: 'challenge' } });
    const cohort = await prisma.cohorts.create({ data: {
      program_id: program.id, slug: name, display_name: name, start_date: new Date('2026-11-23'), end_date: new Date('2026-12-06')
    } });
    cohortId = cohort.id;
    await prisma.cohort_enrollments.create({ data: { cohort_id: cohort.id, user_id: user.id, status: 'joined' } });
  });

  afterAll(async () => { await prisma.$disconnect(); });
  beforeEach(() => {
    // Prisma transactions require real microtasks and timers. Freeze only the application clock.
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'hrtime', 'performance'] });
  });
  afterEach(() => { jest.useRealTimers(); });

  const practice = (cohort: number | null = null) => prisma.practices.create({ data: {
    user_id: userId, cohort_id: cohort, title: '凌晨閱讀', status: 'active', privacy_status: 'private',
    practice_time_periods: [], duration_days: 14, start_date: new Date('2026-11-23'), end_date: new Date('2026-12-06')
  } });

  it('returns each Taipei check-in only within its calendar month', async () => {
    const p = await practice();
    for (const time of ['2026-11-30T15:59:59Z', '2026-11-30T16:00:00Z']) {
      jest.setSystemTime(new Date(time));
      await createCheckIn(p.id, { note: '跨月閱讀' }, userId);
    }
    expect((await getMonthlyCheckInCalendar(p.id, userId, 2026, 11)).checkInDates).toEqual(['2026-11-30']);
    expect((await getMonthlyCheckInCalendar(p.id, userId, 2026, 12)).checkInDates).toEqual(['2026-12-01']);
    expect((await getCheckInStats(p.id, userId)).currentStreak).toBe(2);
  });

  it.each([
    ['2026-11-23T15:59:59Z', '2026-11-23'],
    ['2026-11-23T16:00:00Z', '2026-11-24'],
    ['2026-11-23T23:30:00Z', '2026-11-24'],
    ['2026-11-24T00:00:00Z', '2026-11-24']
  ])('stores and returns the local date at %s', async (now, expected) => {
    const p = await practice();
    jest.setSystemTime(new Date(now));
    const result = await createCheckIn(p.id, { note: '今天讀完第一章' }, userId);
    const saved = await prisma.practice_checkins.findFirstOrThrow({ where: { practice_id: p.id } });
    expect(saved.checkin_date).toEqual(new Date(expected));
    expect(result.data.checkinDate).toBe(expected);
  });

  it('counts only actual check-in days before and after the first morning check-in', async () => {
    const p = await practice();
    jest.setSystemTime(new Date('2026-11-23T23:30:00Z'));
    await prisma.practice_checkins.create({ data: {
      practice_id: p.id, user_id: userId, image_urls: [], checkin_date: new Date('2026-11-23')
    } });
    expect(await getCheckInStats(p.id, userId)).toMatchObject({ totalCheckIns: 1, currentStreak: 1 });
    await createCheckIn(p.id, { note: '早上閱讀' }, userId);
    expect(await getCheckInStats(p.id, userId)).toMatchObject({ totalCheckIns: 2, currentStreak: 2 });
    jest.setSystemTime(new Date('2026-11-25T16:00:00Z'));
    expect((await getCheckInStats(p.id, userId)).currentStreak).toBe(0);
  });

  it('counts each day once even with multiple entries yesterday', async () => {
    const p = await practice();
    jest.setSystemTime(new Date('2026-11-24T23:30:00Z'));
    await prisma.practice_checkins.createMany({ data: ['2026-11-23', '2026-11-24', '2026-11-24'].map(date => ({
      practice_id: p.id, user_id: userId, image_urls: [], checkin_date: new Date(date)
    })) });
    await createCheckIn(p.id, { note: '第三天' }, userId);
    expect((await getCheckInStats(p.id, userId)).currentStreak).toBe(3);
  });

  it('keeps yesterday in the streak after Taiwan midnight', async () => {
    const p = await practice();
    await prisma.practice_checkins.createMany({ data: ['2026-11-23', '2026-11-24'].map(date => ({
      practice_id: p.id, user_id: userId, image_urls: [], checkin_date: new Date(date)
    })) });
    jest.setSystemTime(new Date('2026-11-23T23:30:00Z'));
    expect((await getCheckInStats(p.id, userId)).currentStreak).toBe(2);
  });

  it('allows a challenge at local midnight on its first day but not one second earlier', async () => {
    const p = await practice(cohortId);
    jest.setSystemTime(new Date('2026-11-22T15:59:59Z'));
    await expect(createCheckIn(p.id, { note: '還沒開始' }, userId)).rejects.toMatchObject({ statusCode: 409 });
    jest.setSystemTime(new Date('2026-11-22T16:00:00Z'));
    const result = await createCheckIn(p.id, { note: '第一天' }, userId);
    expect(result.data.checkinDate).toBe('2026-11-23');
    await prisma.practice_checkins.update({ where: { id: result.data.id }, data: { created_at: new Date('2026-11-22T16:00:00Z') } });
    await prisma.practice_checkins.create({ data: { practice_id: p.id, user_id: userId, image_urls: [],
      checkin_date: new Date('2026-11-30'), created_at: new Date('2026-11-29T16:00:00Z') } });
    const metrics = await computeCohortMetrics(cohortId, new Date('2026-11-23'), new Date('2026-11-30'));
    expect(metrics.daily_heatmap).toEqual({ '2026-11-23': 1 });
  });
});
