import { prismaMock } from '@tests/utils/prisma-mock';
jest.mock('@/services/database/prisma.service', () => ({ prisma: prismaMock }));
import { cohortDashboardService } from '@/services/cohort-dashboard.service';
import { ForbiddenError } from '@/middleware/error.middleware';

/**
 * daodao#576 燈塔統計（FR-013／FR-015／FR-016／FR-018／FR-027）。
 * 期望值依 FRD 的 TP-017～TP-024、TP-035、TP-037 推導：
 * 場次 11/01–11/28；A 實踐 10/26–11/22、B 實踐 11/15–12/12；組織時區 Asia/Taipei。
 */
const d = (value: string): Date => new Date(`${value}T00:00:00.000Z`);
/** 台北當天中午（UTC 04:00） */
const taipeiNoon = (value: string): Date => new Date(`${value}T04:00:00.000Z`);
const coach = { id: 42, role: '' };
const cohort = { id: 8, start_date: d('2026-11-01'), end_date: d('2026-11-28'), program: { organization: { timezone: 'Asia/Taipei' } } };

type PracticeSeed = { id: number; user: number; template?: number | null; title?: string; templateTitle?: string; start: string | null; end: string | null };
type CheckinSeed = { id: number; practice: number; user: number; date: string; mood?: string; note?: string };
type CommentSeed = { id: number; user: number; type: 'practice' | 'checkin'; target: number; parent?: number; visibility?: string; at: Date | null };

const seed = (practices: PracticeSeed[], checkins: CheckinSeed[] = [], comments: CommentSeed[] = []): void => {
  prismaMock.cohorts.findFirst.mockResolvedValue(cohort as never);
  prismaMock.practices.findMany.mockResolvedValue(practices.map(p => ({
    id: p.id, user_id: p.user, template_id: p.template ?? null, title: p.title ?? `實踐${p.id}`, start_date: p.start ? d(p.start) : null, end_date: p.end ? d(p.end) : null,
    status: 'active', progress_percentage: null, frequency_min_days: 4, frequency_max_days: 7, duration_days: 14,
    practice_templates: p.templateTitle ? { title: p.templateTitle } : null
  })) as never);
  prismaMock.practice_checkins.findMany.mockResolvedValue(checkins.map(c => ({
    id: c.id, practice_id: c.practice, user_id: c.user, checkin_date: d(c.date), created_at: taipeiNoon(c.date), mood: c.mood ?? null, note: c.note ?? null
  })) as never);
  prismaMock.comments.findMany.mockResolvedValue(comments.map(c => ({
    id: c.id, user_id: c.user, target_type: c.type, target_id: c.target, parent_id: c.parent ?? null, visibility: c.visibility ?? 'public', created_at: c.at
  })) as never);
  prismaMock.cohort_templates.findMany.mockResolvedValue([] as never);
  prismaMock.cohort_enrollments.count.mockResolvedValue(2);
  prismaMock.cohort_enrollments.findMany.mockResolvedValue([] as never);
  prismaMock.users.findMany.mockResolvedValue([{ id: 1, nickname: '阿明' }, { id: 2, nickname: '小芳' }, { id: 3, nickname: '小華' }] as never);
  prismaMock.entity_stats.findMany.mockResolvedValue([] as never);
  prismaMock.reactions.findMany.mockResolvedValue([] as never);
  prismaMock.$queryRaw.mockResolvedValue([] as never);
};

const A = { id: 101, user: 1, template: 10, templateTitle: '晨間書寫', start: '2026-10-26', end: '2026-11-22' };
const B = { id: 102, user: 2, template: 20, templateTitle: '每日閱讀', start: '2026-11-15', end: '2026-12-12' };
// 各含內外邊界的打卡（TP-017）
const boundaryCheckins: CheckinSeed[] = [
  { id: 1, practice: 101, user: 1, date: '2026-10-25' }, { id: 2, practice: 101, user: 1, date: '2026-10-26' },
  { id: 3, practice: 101, user: 1, date: '2026-11-22' }, { id: 4, practice: 101, user: 1, date: '2026-11-23' },
  { id: 5, practice: 102, user: 2, date: '2026-11-14' }, { id: 6, practice: 102, user: 2, date: '2026-11-15' },
  { id: 7, practice: 102, user: 2, date: '2026-12-12' }, { id: 8, practice: 102, user: 2, date: '2026-12-13' }
];

describe('cohortDashboardService — 打卡依實踐期間（FR-015, TP-017）', () => {
  it('counts boundary check-ins outside the cohort dates but inside the practice period, and drops those outside the practice', async () => {
    seed([A, B], boundaryCheckins);
    const result = await cohortDashboardService.get(2, 8, coach, {}, taipeiNoon('2026-12-20'));
    // 10/26 與 12/12 在場次（11/01–11/28）外，但在各自實踐內 → 計入；10/25、11/23、11/14、12/13 在實踐外 → 不計
    expect(result.checkins).toBe(4);
    expect(result.heatmap).toEqual({ '2026-10-26': 1, '2026-11-15': 1, '2026-11-22': 1, '2026-12-12': 1 });
    expect(result.range).toEqual({ from: '2026-10-26', to: '2026-12-12', isDefault: true, notStarted: false, timezone: 'Asia/Taipei' });
  });

  it('intersects a manual date filter with each practice period', async () => {
    seed([A, B], boundaryCheckins);
    const participants = await cohortDashboardService.listParticipants(2, 8, coach, { from: '2026-11-20', to: '2026-11-30', sort: 'nickname', order: 'asc' }, taipeiNoon('2026-12-20'));
    // A：11/20–11/22 ∩ → 11/22 一筆；11/23 雖在篩選內但超出 A 的結束日
    // B：11/20–11/30 ∩ → 沒有打卡（11/15 在篩選前、12/12 在篩選後）
    expect(Object.fromEntries(participants.items.map(row => [row.practiceId, row.checkinCount]))).toEqual({ 101: 1, 102: 0 });
    expect(participants.range).toEqual(expect.objectContaining({ from: '2026-11-20', to: '2026-11-30', isDefault: false }));
  });

  it('builds mood, trend and hour blocks from the same in-period check-ins, in the organization timezone', async () => {
    seed([A, B], [
      { id: 41, practice: 102, user: 2, date: '2026-11-25', mood: 'happy' },
      { id: 42, practice: 102, user: 2, date: '2026-11-26', mood: 'frustrated' },
      { id: 43, practice: 101, user: 1, date: '2026-11-24', mood: 'happy' } // A 已在 11/22 結束 → 不計
    ]);
    const result = await cohortDashboardService.get(2, 8, coach, {}, taipeiNoon('2026-11-26'));
    expect(result.moodDistribution.filter(item => item.count > 0)).toEqual([{ mood: 'happy', count: 1 }, { mood: 'frustrated', count: 1 }]);
    expect(result.trend.days).toHaveLength(14);
    expect(result.trend.days[13]).toEqual({ date: '2026-11-26', count: 1 });
    expect(result.trend).toEqual(expect.objectContaining({ thisWeek: 2, lastWeek: 0, delta: 2 }));
    // 打卡時間為 UTC 04:00 → 台北 12 點
    expect(result.hourHistogram).toEqual({ '12': 2 });
    expect(result.kpi).toEqual({ enrolled: 2, activated: 1, activeThisWeek: 1 });
  });

  it('computes activeThisWeek using the organization calendar week instead of UTC week (FR-017)', async () => {
    // 2026-11-29T17:00:00Z = 台北 2026-11-30（週一）01:00
    seed([B], [
      { id: 51, practice: 102, user: 2, date: '2026-11-29' }, // 上週日（台北）
      { id: 52, practice: 102, user: 3, date: '2026-11-30' } // 本週一（台北），即使 UTC 仍是週日
    ]);
    const result = await cohortDashboardService.get(2, 8, coach, {}, new Date('2026-11-29T17:00:00.000Z'));
    expect(result.kpi.activeThisWeek).toBe(1);
  });

  it('rejects a cohort outside the actor organizations', async () => {
    prismaMock.cohorts.findFirst.mockResolvedValue(null);
    await expect(cohortDashboardService.get(2, 8, coach, {}, taipeiNoon('2026-11-26'))).rejects.toBeInstanceOf(ForbiddenError);
    await expect(cohortDashboardService.listParticipants(2, 8, coach, { sort: 'nickname', order: 'asc' }, taipeiNoon('2026-11-26'))).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe('cohortDashboardService — 預設區間（FR-016, TP-018）', () => {
  const today = taipeiNoon('2026-11-26');

  it('all practices: union of started practices from start date to min(today, end date)', async () => {
    seed([A, B]);
    const result = await cohortDashboardService.get(2, 8, coach, {}, today);
    expect(result.range).toEqual(expect.objectContaining({ from: '2026-10-26', to: '2026-11-26', isDefault: true, notStarted: false }));
  });

  it('a single template uses only that template practices: ended A → its end date, ongoing B → today', async () => {
    seed([A, B]);
    expect((await cohortDashboardService.get(2, 8, coach, { practiceGroup: 'template:10' }, today)).range).toEqual(expect.objectContaining({ from: '2026-10-26', to: '2026-11-22' }));
    expect((await cohortDashboardService.get(2, 8, coach, { practiceGroup: 'template:20' }, today)).range).toEqual(expect.objectContaining({ from: '2026-11-15', to: '2026-11-26' }));
  });

  it('when every practice has not started, shows the planned period flagged notStarted (never a reversed range)', async () => {
    seed([{ id: 201, user: 1, template: 30, start: '2026-12-01', end: '2026-12-14' }, { id: 202, user: 2, template: 31, start: '2026-12-05', end: '2026-12-20' }]);
    const result = await cohortDashboardService.get(2, 8, coach, {}, today);
    expect(result.range).toEqual(expect.objectContaining({ from: '2026-12-01', to: '2026-12-20', notStarted: true }));
  });

  it('a not-started template alongside started ones keeps its own planned period when selected', async () => {
    const C = { id: 203, user: 3, template: 40, start: '2026-12-01', end: '2026-12-14' };
    seed([A, B, C]);
    expect((await cohortDashboardService.get(2, 8, coach, {}, today)).range).toEqual(expect.objectContaining({ from: '2026-10-26', to: '2026-11-26', notStarted: false }));
    expect((await cohortDashboardService.get(2, 8, coach, { practiceGroup: 'template:40' }, today)).range).toEqual(expect.objectContaining({ from: '2026-12-01', to: '2026-12-14', notStarted: true }));
  });

  it('a one-sided manual filter beyond the default end never produces from > to', async () => {
    seed([A]);
    const result = await cohortDashboardService.get(2, 8, coach, { practiceGroup: 'template:10', from: '2026-11-25' }, today);
    expect(result.range.from <= result.range.to).toBe(true);
    expect(result.range).toEqual(expect.objectContaining({ from: '2026-11-25', to: '2026-11-25', isDefault: false }));
    expect(result.checkins).toBe(0);
  });

  it('does not fall back to cohort dates for a practice missing its period; reports it as a data issue', async () => {
    seed([A, { id: 301, user: 3, template: null, start: null, end: null }], [{ id: 9, practice: 301, user: 3, date: '2026-11-10' }, { id: 10, practice: 101, user: 1, date: '2026-11-10' }]);
    const result = await cohortDashboardService.get(2, 8, coach, {}, today);
    expect(result.checkins).toBe(1);
    expect(result.dataIssues.practicesWithoutValidPeriod).toEqual([301]);
  });
});

describe('cohortDashboardService.listParticipants — 首次打卡日（FR-018, TP-020）', () => {
  it('keeps the first check-in date of the whole practice history regardless of the filter, null when never checked in', async () => {
    seed(
      [{ id: 401, user: 1, template: 10, templateTitle: '晨間書寫', start: '2026-10-28', end: '2026-11-30' }, { id: 402, user: 2, template: 10, templateTitle: '晨間書寫', start: '2026-10-28', end: '2026-11-30' }],
      [{ id: 11, practice: 401, user: 1, date: '2026-10-30' }, { id: 12, practice: 401, user: 1, date: '2026-11-12' }]
    );
    const result = await cohortDashboardService.listParticipants(2, 8, coach, { from: '2026-11-10', to: '2026-11-15', sort: 'firstCheckinDate', order: 'asc' }, taipeiNoon('2026-11-26'));
    expect(result.items.map(row => [row.practiceId, row.firstCheckinDate, row.checkinCount])).toEqual([[401, '2026-10-30', 1], [402, null, 0]]);
    // 降冪時未打卡仍排最後
    const desc = await cohortDashboardService.listParticipants(2, 8, coach, { sort: 'firstCheckinDate', order: 'desc' }, taipeiNoon('2026-11-26'));
    expect(desc.items.map(row => row.firstCheckinDate)).toEqual(['2026-10-30', null]);
  });
});

describe('cohortDashboardService — 模板分組（FR-027, TP-037）', () => {
  const sameName = [
    { id: 501, user: 1, template: 10, templateTitle: '共讀', start: '2026-11-01', end: '2026-11-14' },
    { id: 502, user: 2, template: 10, templateTitle: '共讀', start: '2026-11-01', end: '2026-11-14' },
    { id: 503, user: 3, template: 11, templateTitle: '共讀', start: '2026-11-01', end: '2026-11-28' },
    { id: 504, user: 3, template: null, title: '共讀', start: '2026-11-03', end: '2026-11-10' }
  ];
  const checkins: CheckinSeed[] = [
    { id: 21, practice: 501, user: 1, date: '2026-11-02' }, { id: 22, practice: 502, user: 2, date: '2026-11-02' }, { id: 23, practice: 502, user: 2, date: '2026-11-03' },
    { id: 24, practice: 503, user: 3, date: '2026-11-05' }, { id: 25, practice: 504, user: 3, date: '2026-11-05' }
  ];

  it('keeps same-named templates apart and aggregates practices of the same template across learners', async () => {
    seed(sameName, checkins);
    const result = await cohortDashboardService.get(2, 8, coach, {}, taipeiNoon('2026-11-26'));
    expect(result.practices.map(option => [option.key, option.title, option.startDate, option.endDate, option.practiceCount])).toEqual([
      ['template:10', '共讀', '2026-11-01', '2026-11-14', 2],
      ['template:11', '共讀', '2026-11-01', '2026-11-28', 1],
      ['practice:504', '共讀', '2026-11-03', '2026-11-10', 1]
    ]);
    expect(result.practiceOverview.map(row => [row.key, row.startedCount, row.checkinCount])).toEqual([
      ['template:10', 2, 3], ['template:11', 1, 1], ['practice:504', 1, 1]
    ]);
  });

  it('filters by template id, not by title', async () => {
    seed(sameName, checkins);
    const dashboard = await cohortDashboardService.get(2, 8, coach, { practiceGroup: 'template:10' }, taipeiNoon('2026-11-26'));
    expect(dashboard.checkins).toBe(3);
    const participants = await cohortDashboardService.listParticipants(2, 8, coach, { practiceGroup: 'template:10', sort: 'nickname', order: 'asc' }, taipeiNoon('2026-11-26'));
    expect(participants.items.map(row => row.practiceId).sort()).toEqual([501, 502]);
  });

  it('a renamed template keeps the same group and counts', async () => {
    seed(sameName.map(p => (p.template === 10 ? { ...p, templateTitle: '共讀（改名）' } : p)), checkins);
    const result = await cohortDashboardService.get(2, 8, coach, { practiceGroup: 'template:10' }, taipeiNoon('2026-11-26'));
    expect(result.checkins).toBe(3);
    expect(result.practices[0]).toEqual(expect.objectContaining({ key: 'template:10', title: '共讀（改名）' }));
  });
});

describe('cohortDashboardService.listParticipants — 留言口徑（FR-013, TP-024, TP-035）', () => {
  const P1 = { id: 601, user: 1, template: 10, start: '2026-11-01', end: '2026-11-30' };
  const P2 = { id: 602, user: 2, template: 10, start: '2026-11-01', end: '2026-11-30' };
  const rows = async (query: { from?: string; to?: string }) => {
    const result = await cohortDashboardService.listParticipants(2, 8, coach, { ...query, sort: 'nickname', order: 'asc' }, taipeiNoon('2026-11-28'));
    return Object.fromEntries(result.items.map(row => [row.userId, { received: row.receivedCommentCount, published: row.publishedCommentCount, checkins: row.checkinCount }]));
  };

  it('A comments under B check-in → A published +1, B received +1; A own-practice comment does not count as published', async () => {
    seed([P1, P2], [{ id: 31, practice: 602, user: 2, date: '2026-11-20' }], [
      { id: 1, user: 1, type: 'checkin', target: 31, at: taipeiNoon('2026-11-21') },
      { id: 2, user: 1, type: 'practice', target: 601, at: taipeiNoon('2026-11-21') }
    ]);
    expect(await rows({})).toEqual({ 1: { received: 1, published: 1, checkins: 0 }, 2: { received: 1, published: 0, checkins: 1 } });
  });

  it('counts practice comments, check-in comments and replies of all authors as received, once each, and hides comments the coach cannot see', async () => {
    seed([P1, P2], [{ id: 32, practice: 601, user: 1, date: '2026-11-10' }], [
      // 實踐留言 2 則＋打卡留言與回覆共 4 則 → 6（FR-013 驗收）
      { id: 11, user: 2, type: 'practice', target: 601, at: taipeiNoon('2026-11-11') },
      { id: 12, user: 42, type: 'practice', target: 601, at: taipeiNoon('2026-11-11') },
      { id: 13, user: 2, type: 'checkin', target: 32, at: taipeiNoon('2026-11-11') },
      { id: 14, user: 1, type: 'checkin', target: 32, parent: 13, at: taipeiNoon('2026-11-12') },
      { id: 15, user: 42, type: 'checkin', target: 32, at: taipeiNoon('2026-11-12') },
      { id: 16, user: 2, type: 'checkin', target: 32, parent: 15, at: taipeiNoon('2026-11-12') },
      // 其他成員的私密留言：帶領人看不到 → 不計
      { id: 17, user: 2, type: 'checkin', target: 32, visibility: 'private', at: taipeiNoon('2026-11-12') }
    ]);
    const result = await rows({});
    expect(result[1].received).toBe(6);
    // 小芳（user 2）在阿明實踐下：11、13、16 → 發表 3（帶領人 42 不是參與者列）
    expect(result[2].published).toBe(3);
  });

  it('filters comments by the date they were sent, not by the target check-in date; unknown send time stays out of dated ranges', async () => {
    seed([P1, P2], [{ id: 33, practice: 602, user: 2, date: '2026-11-20' }], [
      { id: 21, user: 1, type: 'checkin', target: 33, at: new Date('2026-11-25T17:00:00.000Z') }, // 台北 11/26 01:00
      { id: 22, user: 1, type: 'checkin', target: 33, at: null }
    ]);
    expect(await rows({ from: '2026-11-20', to: '2026-11-20' })).toEqual({ 1: { received: 0, published: 0, checkins: 0 }, 2: { received: 0, published: 0, checkins: 1 } });
    expect(await rows({ from: '2026-11-26', to: '2026-11-26' })).toEqual({ 1: { received: 0, published: 1, checkins: 0 }, 2: { received: 1, published: 0, checkins: 0 } });
  });
});
