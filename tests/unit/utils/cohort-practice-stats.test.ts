import { attributeVisibleComments, calendarDayIn, commentMetrics, resolveStatsRange, weekStartDay, type StatsPractice } from '@/utils/cohort-practice-stats';

/** daodao#576 純規則：期望值依 FRD TP-018、TP-024、TP-035 推導 */
const practice = (id: number, startDate: string | null, endDate: string | null, userId = id): StatsPractice => ({ id, userId, templateId: null, title: `p${id}`, startDate, endDate });

describe('resolveStatsRange（FR-016）', () => {
  it('clips a manual range to the in-scope practice periods so the shown range matches what is counted (TP-018)', () => {
    // A 10/26–11/22：手動 09/28～11/29 → 有效 10/26～11/22
    expect(resolveStatsRange([A], { from: '2026-09-28', to: '2026-11-29' }, '2026-11-26')).toEqual(expect.objectContaining({ from: '2026-10-26', to: '2026-11-22', isDefault: false }));
    // A＋B（10/26–12/12）：手動 09/28～11/20 → 10/26～11/20
    expect(resolveStatsRange([A, B], { from: '2026-09-28', to: '2026-11-20' }, '2026-11-26')).toEqual(expect.objectContaining({ from: '2026-10-26', to: '2026-11-20' }));
    // 手動區間完全在實踐期間外：保留原值（查無資料），不產生反向區間
    expect(resolveStatsRange([A], { from: '2026-01-01', to: '2026-01-31' }, '2026-11-26')).toEqual(expect.objectContaining({ from: '2026-01-01', to: '2026-01-31' }));
  });
  const A = practice(1, '2026-10-26', '2026-11-22');
  const B = practice(2, '2026-11-15', '2026-12-12');

  it('TP-018：今天 11/26，全部＝10/26–11/26、A＝10/26–11/22、B＝11/15–11/26', () => {
    expect(resolveStatsRange([A, B], {}, '2026-11-26')).toEqual({ from: '2026-10-26', to: '2026-11-26', isDefault: true, notStarted: false });
    expect(resolveStatsRange([A], {}, '2026-11-26')).toEqual(expect.objectContaining({ from: '2026-10-26', to: '2026-11-22' }));
    expect(resolveStatsRange([B], {}, '2026-11-26')).toEqual(expect.objectContaining({ from: '2026-11-15', to: '2026-11-26' }));
  });

  it('起日當天算已開始；全部未開始用預定期間並標示 notStarted', () => {
    expect(resolveStatsRange([B], {}, '2026-11-15')).toEqual(expect.objectContaining({ from: '2026-11-15', to: '2026-11-15', notStarted: false }));
    expect(resolveStatsRange([B], {}, '2026-11-14')).toEqual(expect.objectContaining({ from: '2026-11-15', to: '2026-12-12', notStarted: true }));
  });

  it('手動篩選保留；只給一端且越過預設時不產生反向區間', () => {
    expect(resolveStatsRange([A, B], { from: '2026-11-10', to: '2026-11-15' }, '2026-11-26')).toEqual({ from: '2026-11-10', to: '2026-11-15', isDefault: false, notStarted: false });
    const onlyTo = resolveStatsRange([B], { to: '2026-11-01' }, '2026-11-26');
    expect(onlyTo.from <= onlyTo.to).toBe(true);
  });

  it('缺起訖或起訖顛倒的實踐不參與預設區間（不虛構期間）', () => {
    expect(resolveStatsRange([A, practice(3, null, null), practice(4, '2026-12-01', '2026-11-01')], {}, '2026-11-26')).toEqual(expect.objectContaining({ from: '2026-10-26', to: '2026-11-22' }));
  });
});

describe('commentMetrics（FR-013, TP-024）', () => {
  const coach = { id: 99, role: '' };
  const practices = [practice(1, '2026-11-01', '2026-11-30', 10), practice(2, '2026-11-01', '2026-11-30', 20), practice(3, '2026-11-01', '2026-11-30', 10)];
  const checkins = [{ id: 100, practiceId: 2 }, { id: 101, practiceId: 1 }];
  const at = new Date('2026-11-21T04:00:00.000Z');
  const row = (id: number, userId: number, targetType: string, targetId: number, parentId: number | null = null) => ({ id, userId, targetType, targetId, parentId, visibility: 'public', createdAt: at });

  it('A（user 10，兩個實踐）在 B 的實踐與打卡下各留言一則 → A 發表 +2、B 收到 +2、總數 +2；A 自有實踐留言不算發表', () => {
    const comments = attributeVisibleComments(practices, checkins, [
      row(1, 10, 'practice', 2), row(2, 10, 'checkin', 100), row(3, 10, 'checkin', 101), row(4, 20, 'checkin', 101, 3)
    ], coach);
    const metrics = commentMetrics(comments, null, 'Asia/Taipei');
    expect(metrics.publishedByUser.get(10)).toBe(2);
    expect(metrics.receivedByPractice.get(2)).toBe(2);
    // A 自有實踐 1：A 的留言＋B 的回覆 → 收到 2；B 的回覆算 B 發表 1
    expect(metrics.receivedByPractice.get(1)).toBe(2);
    expect(metrics.publishedByUser.get(20)).toBe(1);
    // 總數按留言本體：4 則，不是收到（4）＋發表（3）
    expect(metrics.total).toBe(4);
  });

  it('同一留言列重複出現只算一次；回覆掛在別的目標或父留言不可見時不計', () => {
    const comments = attributeVisibleComments(practices, checkins, [
      row(1, 10, 'practice', 2), row(1, 10, 'practice', 2),
      { ...row(2, 30, 'practice', 2), visibility: 'private' },
      row(3, 20, 'practice', 2, 2),
      row(4, 20, 'checkin', 100, 1)
    ], coach);
    expect(comments.map(comment => comment.id)).toEqual([1]);
  });
});

describe('weekStartDay（FR-017 本週依組織時區）', () => {
  it('a Taipei Monday 01:00 check-in belongs to this week, not last week', () => {
    const mondayEarlyTaipei = new Date('2026-11-29T17:00:00.000Z'); // 台北 11/30（週一）01:00
    const today = calendarDayIn(mondayEarlyTaipei, 'Asia/Taipei');
    expect(today).toBe('2026-11-30');
    expect(weekStartDay(today)).toBe('2026-11-30');
  });

  it('returns the Monday of the same week for mid-week and Sunday', () => {
    expect(weekStartDay('2026-12-02')).toBe('2026-11-30');
    expect(weekStartDay('2026-12-06')).toBe('2026-11-30');
  });
});
