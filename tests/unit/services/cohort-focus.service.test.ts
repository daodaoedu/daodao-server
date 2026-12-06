import { prismaMock } from '@tests/utils/prisma-mock';
jest.mock('@/services/database/prisma.service', () => ({ prisma: prismaMock }));
import { cohortFocusService, evaluateFocusPractice, type FocusCheckin } from '@/services/cohort-focus.service';
import { ForbiddenError } from '@/middleware/error.middleware';

const HOUR = 3_600_000;
const NOW = new Date('2026-07-22T12:00:00Z');
const ago = (ms: number): Date => new Date(NOW.getTime() - ms);
const checkin = (id: number, msAgo: number): FocusCheckin => ({ id, createdAt: ago(msAgo), checkinDate: new Date(ago(msAgo).toISOString().slice(0, 10)) });

describe('evaluateFocusPractice — time boundaries (FR-002～004)', () => {
  it('does not list a practice whose last check-in is exactly 72h ago and has no progress event', () => {
    expect(evaluateFocusPractice([checkin(1, 200 * HOUR), checkin(2, 72 * HOUR)], NOW)).toBeNull();
  });

  it('lists no_recent_checkin once the last check-in is 72h + 1ms ago, with no events and no default target', () => {
    const result = evaluateFocusPractice([checkin(1, 200 * HOUR), checkin(2, 72 * HOUR + 1)], NOW);
    expect(result).toEqual(expect.objectContaining({ reason: 'no_recent_checkin', events: [], defaultCheckinId: null, hoursSinceLastCheckin: 72 }));
    expect(result?.lastCheckinAt).toEqual(ago(72 * HOUR + 1));
  });

  it('a single check-in older than 72h is only no_recent_checkin (not first_checkin)', () => {
    const result = evaluateFocusPractice([checkin(1, 80 * HOUR)], NOW);
    expect(result?.reason).toBe('no_recent_checkin');
    expect(result?.events).toEqual([]);
  });

  it('a single check-in within 72h (inclusive) is a first_checkin event targeting that check-in', () => {
    const result = evaluateFocusPractice([checkin(5, 72 * HOUR)], NOW);
    expect(result).toEqual(expect.objectContaining({ reason: 'recent_progress', defaultCheckinId: 5 }));
    expect(result?.events).toEqual([{ kind: 'first_checkin', checkinId: 5, occurredAt: ago(72 * HOUR), firstCheckinAt: ago(72 * HOUR) }]);
  });

  it('return_after_break when the gap is exactly 72h and the return is exactly 24h ago', () => {
    const result = evaluateFocusPractice([checkin(1, 96 * HOUR), checkin(2, 24 * HOUR)], NOW);
    expect(result?.events).toEqual([{ kind: 'return_after_break', checkinId: 2, occurredAt: ago(24 * HOUR), firstCheckinAt: ago(96 * HOUR) }]);
    expect(result?.defaultCheckinId).toBe(2);
  });

  it('no return_after_break when the gap is 1ms short of 72h', () => {
    expect(evaluateFocusPractice([checkin(1, 96 * HOUR - 1), checkin(2, 24 * HOUR)], NOW)).toBeNull();
  });

  it('month_milestone when the first check-in is exactly 720h ago and there is a check-in within 24h', () => {
    const result = evaluateFocusPractice([checkin(1, 720 * HOUR), checkin(2, 60 * HOUR), checkin(3, 2 * HOUR), checkin(4, HOUR)], NOW);
    expect(result?.events).toEqual([{ kind: 'month_milestone', checkinId: 4, occurredAt: ago(HOUR), firstCheckinAt: ago(720 * HOUR) }]);
  });

  it('no month_milestone 1ms before 720h', () => {
    expect(evaluateFocusPractice([checkin(1, 720 * HOUR - 1), checkin(2, 60 * HOUR), checkin(3, HOUR)], NOW)).toBeNull();
  });

  it('emits one event per reason but a single, stable default target on identical timestamps (larger checkinId wins)', () => {
    const items = [checkin(1, 800 * HOUR), checkin(3, 100 * HOUR), checkin(7, 5 * HOUR), checkin(5, 5 * HOUR)];
    const forward = evaluateFocusPractice(items, NOW);
    const reversed = evaluateFocusPractice([...items].reverse(), NOW);
    expect(forward?.events.map(e => [e.kind, e.checkinId])).toEqual([['return_after_break', 5], ['month_milestone', 7]]);
    expect(forward?.defaultCheckinId).toBe(7);
    expect(reversed?.defaultCheckinId).toBe(7);
  });
});

describe('cohortFocusService.get', () => {
  const user = (nickname: string) => ({ nickname, contacts: { photo_url: null } });
  const practice = (id: number, userId: number, start: string | null, end: string | null) => ({
    id, user_id: userId, title: `實踐 ${id}`, template_id: id === 31 ? 4 : null,
    start_date: start ? new Date(`${start}T00:00:00Z`) : null, end_date: end ? new Date(`${end}T00:00:00Z`) : null,
    practice_templates: id === 31 ? { title: '模板標題' } : null, users: user(`u${userId}`)
  });
  const row = (id: number, practiceId: number, msAgo: number) => ({ id, practice_id: practiceId, created_at: ago(msAgo), checkin_date: new Date('2026-07-01T00:00:00Z') });

  it('rejects coaches outside the organization', async () => {
    prismaMock.cohorts.findFirst.mockResolvedValue(null);
    await expect(cohortFocusService.get(2, 8, 42)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it.each([
    ['status archived', { status: 'archived', archived_at: null }],
    ['archived_at recorded', { status: 'published', archived_at: new Date('2026-07-01T00:00:00Z') }]
  ])('lists nothing for an archived cohort (%s) — archived practices are no longer in progress (FR-001, TP-038)', async (_label, state) => {
    prismaMock.cohorts.findFirst.mockResolvedValue({ id: 8, ...state, program: { organization: { timezone: 'Asia/Taipei' } } } as never);
    const result = await cohortFocusService.get(2, 8, 42, new Date('2026-07-22T17:00:00Z'));
    expect(result.items).toEqual([]);
    expect(result.timezone).toBe('Asia/Taipei');
    expect(prismaMock.practices.findMany).not.toHaveBeenCalled();
  });

  it('orders no_recent first (oldest first), then recent_progress (newest event first), applies the org-timezone date window, and counts visible comments per practice', async () => {
    // 2026-07-22T17:00Z = 2026-07-23 01:00 in Taipei
    const now = new Date('2026-07-22T17:00:00Z');
    const since = (ms: number): Date => new Date(now.getTime() - ms);
    prismaMock.cohorts.findFirst.mockResolvedValue({ id: 8, status: 'published', archived_at: null, program: { organization: { timezone: 'Asia/Taipei' } } } as never);
    prismaMock.practices.findMany
      .mockResolvedValueOnce([
        practice(31, 77, '2026-07-01', '2026-08-01'),
        practice(32, 78, '2026-07-01', '2026-08-01'),
        practice(33, 79, '2026-07-01', '2026-08-01'),
        practice(34, 80, '2026-07-01', '2026-08-01'),
        practice(35, 81, '2026-07-01', '2026-07-22') // ended yesterday in Taipei
      ] as never)
      .mockResolvedValueOnce([{ id: 31, user_id: 77 }, { id: 32, user_id: 78 }, { id: 33, user_id: 79 }, { id: 34, user_id: 80 }] as never);
    prismaMock.practice_checkins.findMany
      .mockResolvedValueOnce([
        { ...row(1, 31, 0), created_at: since(100 * HOUR) },
        { ...row(2, 32, 0), created_at: since(200 * HOUR) },
        { ...row(3, 33, 0), created_at: since(10 * HOUR) },
        { ...row(4, 34, 0), created_at: since(2 * HOUR) },
        { ...row(5, 35, 0), created_at: since(200 * HOUR) }
      ] as never)
      .mockResolvedValueOnce([{ id: 1, practice_id: 31 }, { id: 2, practice_id: 32 }, { id: 3, practice_id: 33 }, { id: 4, practice_id: 34 }] as never);
    prismaMock.cohort_messages.findMany.mockResolvedValue([] as never);
    const comment = (id: number, targetType: string, targetId: number) => ({ id, user_id: 77, target_id: targetId, target_type: targetType, visibility: 'public', parent_id: null, content: 'hi', created_at: since(HOUR), author_role: null, users: { nickname: 'x' } });
    prismaMock.comments.findMany.mockResolvedValue([comment(100, 'practice', 34), comment(101, 'checkin', 4), comment(102, 'practice', 31)] as never);

    const result = await cohortFocusService.get(2, 8, 42, now);

    expect(result.timezone).toBe('Asia/Taipei');
    expect(result.evaluatedAt).toEqual(now);
    expect(result.items.map(i => [i.practiceId, i.reason])).toEqual([
      [32, 'no_recent_checkin'], [31, 'no_recent_checkin'], [34, 'recent_progress'], [33, 'recent_progress']
    ]);
    expect(result.items.find(i => i.practiceId === 34)?.commentCount).toBe(2);
    expect(result.items.find(i => i.practiceId === 31)).toEqual(expect.objectContaining({ commentCount: 1, practiceTitle: '模板標題', templateId: 4, defaultCheckinId: null, userId: 77 }));
    expect(result.items.find(i => i.practiceId === 33)?.commentCount).toBe(0);
    expect(JSON.stringify(result)).not.toMatch(/needsEncouragement|celebrations|momentDescription|email/);
  });
});
