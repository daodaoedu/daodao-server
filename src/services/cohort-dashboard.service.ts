import { Prisma } from '../../generated/prisma';
import { ForbiddenError } from '../middleware/error.middleware';
import type { AuthUser } from '../types/comment.types';
import { inclusiveEndDate } from '../utils/date-utils';
import {
  calendarDayIn, commentMetrics, dateColumnDay, firstCheckinDates, hasValidPeriod, hourIn, isWithinPracticePeriod,
  practiceGroupKey, practiceGroupOptions, resolveStatsRange, scopedCheckins, shiftDay, toViewer, weekStartDay,
  type PracticeGroupOption, type StatsCheckin, type StatsPractice
} from '../utils/cohort-practice-stats';
import type { CohortDashboardQuery, CohortParticipantsQuery } from '../validators/cohort-dashboard.validators';
import { APP_TIMEZONE } from './cohort-run-state';
import { loadCohortPracticeData, type LoadedPractice } from './cohort-practice-data.service';
import { prisma } from './database/prisma.service';

/**
 * 燈塔儀表板與參與者明細（daodao#576）：
 * - 打卡逐筆依所屬實踐起訖判斷，不以場次起訖裁切；手動日期與實踐期間取交集（FR-015）
 * - 預設區間由實踐期間推導，回應帶出實際區間與 notStarted（FR-016）
 * - 篩選／彙整以 template_id 分組（無模板以 practiceId），名稱只供顯示（FR-027）
 * - 留言指標沿用 comment-visibility 可見性，依送出時間套日期（FR-013）
 */

const MOODS = ['happy', 'good', 'neutral', 'bored', 'frustrated', 'give_up'] as const;
const TREND_DAYS = 14;

/** 確認呼叫者為場次所屬組織的有效成員，回傳場次與組織時區 */
const assertCoach = async (programId: number, cohortId: number, actorId: number) => {
  const cohort = await prisma.cohorts.findFirst({
    where: { id: cohortId, program_id: programId, program: { organization: { status: 'active', organization_members: { some: { user_id: actorId } } } } },
    select: { id: true, start_date: true, end_date: true, program: { select: { organization: { select: { timezone: true } } } } }
  });
  if (!cohort) throw new ForbiddenError('無權限查看此場次儀表板');
  return { ...cohort, timezone: cohort.program?.organization?.timezone || APP_TIMEZONE };
};

/** 場次已綁定模板（還沒有學員實踐的模板也要出現在篩選選項；期間＝綁定開始日＋模板天數） */
const loadBindings = async (cohortId: number, cohortStartDate: Date) => {
  const rows = await prisma.cohort_templates.findMany({
    where: { cohort_id: cohortId, unbound_at: null },
    orderBy: [{ bound_at: 'asc' }, { id: 'asc' }],
    select: { template_id: true, start_date: true, practice_template: { select: { title: true, duration_days: true } } }
  });
  return rows.map(row => {
    const start = row.start_date ?? cohortStartDate;
    return {
      templateId: row.template_id, title: row.practice_template.title,
      startDate: dateColumnDay(start), endDate: row.practice_template.duration_days ? dateColumnDay(inclusiveEndDate(start, row.practice_template.duration_days)) : null
    };
  });
};

/** 依 practiceGroup 篩出實踐；未帶＝全部 */
const scopePractices = <T extends StatsPractice>(practices: T[], group: string | undefined): T[] =>
  group ? practices.filter(practice => practiceGroupKey(practice) === group) : practices;

const countBy = <T>(items: T[], key: (item: T) => string): Map<string, number> => {
  const result = new Map<string, number>();
  for (const item of items) result.set(key(item), (result.get(key(item)) ?? 0) + 1);
  return result;
};

/** 實踐總覽一列（某模板分組在區間內的打卡彙整） */
const overviewRow = (option: PracticeGroupOption, checkins: StatsCheckin[]) => {
  const activeDays = new Set(checkins.map(checkin => checkin.checkinDate)).size;
  const participantDays = new Set(checkins.map(checkin => `${checkin.userId}:${checkin.checkinDate}`)).size;
  return {
    key: option.key, templateId: option.templateId, practiceId: option.practiceId, title: option.title, startDate: option.startDate, endDate: option.endDate,
    startedCount: new Set(checkins.map(checkin => checkin.userId)).size,
    checkinCount: checkins.length,
    avgCheckinPeople: activeDays === 0 ? 0 : Math.round((participantDays / activeDays) * 10) / 10,
    avgCheckinLength: checkins.length === 0 ? 0 : Math.round(checkins.reduce((sum, checkin) => sum + checkin.noteLength, 0) / checkins.length)
  };
};

const invalidPeriodIds = (practices: LoadedPractice[]): number[] => practices.filter(practice => !hasValidPeriod(practice)).map(practice => practice.id);

const getDashboard = async (programId: number, cohortId: number, actor: number | AuthUser, query: CohortDashboardQuery, now = new Date()) => {
  const viewer = toViewer(actor);
  const cohort = await assertCoach(programId, cohortId, viewer.id);
  const today = calendarDayIn(now, cohort.timezone);
  const [data, bindings, enrolled] = await Promise.all([
    loadCohortPracticeData(cohortId, viewer, { comments: false }),
    loadBindings(cohortId, cohort.start_date),
    prisma.cohort_enrollments.count({ where: { cohort_id: cohortId, status: 'joined', role: 'member' } })
  ]);
  const options = practiceGroupOptions(data.practices, bindings);
  const scope = scopePractices(data.practices, query.practiceGroup);
  const scopeIds = new Set(scope.map(practice => practice.id));
  const range = resolveStatsRange(scope, query, today);
  const practiceById = new Map(data.practices.map(practice => [practice.id, practice]));
  const inPeriod = data.checkins.filter(checkin => {
    const practice = practiceById.get(checkin.practiceId);
    return practice !== undefined && isWithinPracticePeriod(checkin, practice);
  });
  const scopeInPeriod = inPeriod.filter(checkin => scopeIds.has(checkin.practiceId));
  const inRange = scopedCheckins(scopeInPeriod, scope, range);
  // 本週依組織時區的日曆週（週一起）與打卡日判斷，不用 UTC 週界（FR-017）
  const weekStart = weekStartDay(today);

  const tagRows = scope.length === 0 ? [] : await prisma.$queryRaw<Array<{ tag: string; count: bigint }>>`
    SELECT t.name AS tag, COUNT(*)::bigint AS count
    FROM entity_tags et JOIN tags t ON t.id = et.tag_id
    WHERE et.entity_type = 'practice' AND et.entity_id IN (${Prisma.join(scope.map(practice => practice.id))})
    GROUP BY t.name ORDER BY count DESC, t.name ASC LIMIT 10
  `;

  const trendStart = shiftDay(today, -(TREND_DAYS - 1));
  const trendByDay = countBy(scopeInPeriod.filter(checkin => checkin.checkinDate >= trendStart && checkin.checkinDate <= today), checkin => checkin.checkinDate);
  const trendDays = Array.from({ length: TREND_DAYS }, (_, index) => { const date = shiftDay(trendStart, index); return { date, count: trendByDay.get(date) ?? 0 }; });
  const thisWeek = trendDays.slice(TREND_DAYS - 7).reduce((sum, item) => sum + item.count, 0);
  const lastWeek = trendDays.slice(0, TREND_DAYS - 7).reduce((sum, item) => sum + item.count, 0);
  const moodByKey = countBy(inRange.filter(checkin => checkin.mood !== null), checkin => checkin.mood as string);
  const allInRange = scopedCheckins(inPeriod, data.practices, range);
  const overviewByKey = new Map<string, StatsCheckin[]>();
  for (const checkin of allInRange) {
    const key = practiceGroupKey(practiceById.get(checkin.practiceId) as LoadedPractice);
    overviewByKey.set(key, [...(overviewByKey.get(key) ?? []), checkin]);
  }

  return {
    computedAt: now,
    range: { from: range.from, to: range.to, isDefault: range.isDefault, notStarted: range.notStarted, timezone: cohort.timezone },
    practiceGroup: query.practiceGroup ?? null,
    practices: options,
    kpi: {
      enrolled,
      activated: new Set(scopeInPeriod.map(checkin => checkin.userId)).size,
      activeThisWeek: new Set(scopeInPeriod.filter(checkin => checkin.checkinDate >= weekStart && checkin.checkinDate <= today).map(checkin => checkin.userId)).size
    },
    checkins: inRange.length,
    practiceOverview: options.map(option => overviewRow(option, overviewByKey.get(option.key) ?? [])),
    heatmap: Object.fromEntries([...countBy(inRange, checkin => checkin.checkinDate)].sort(([a], [b]) => a.localeCompare(b))),
    tagDistribution: tagRows.map(row => ({ tag: row.tag, count: Number(row.count) })),
    moodDistribution: MOODS.map(mood => ({ mood, count: moodByKey.get(mood) ?? 0 })),
    trend: { days: trendDays, thisWeek, lastWeek, delta: thisWeek - lastWeek },
    hourHistogram: Object.fromEntries([...countBy(inRange.filter(checkin => checkin.createdAt !== null), checkin => String(hourIn(checkin.createdAt as Date, cohort.timezone)))].sort(([a], [b]) => Number(a) - Number(b))),
    dataIssues: { practicesWithoutValidPeriod: invalidPeriodIds(data.practices) }
  };
};

type ParticipantRow = {
  userId: number; nickname: string | null; email: string | null; practiceId: number; practiceGroup: string; practiceTitle: string;
  firstCheckinDate: string | null; checkinCount: number; receivedCommentCount: number; publishedCommentCount: number; viewCount: number; reactionCount: number;
};

const compareRows = (sort: CohortParticipantsQuery['sort'], order: CohortParticipantsQuery['order']) => (a: ParticipantRow, b: ParticipantRow): number => {
  const left = a[sort];
  const right = b[sort];
  // NULLS LAST（不論升降冪）
  if (left === null && right !== null) return 1;
  if (right === null && left !== null) return -1;
  let result = 0;
  if (left !== null && right !== null) result = typeof left === 'number' && typeof right === 'number' ? left - right : String(left).localeCompare(String(right), 'zh-Hant');
  if (order === 'desc') result = -result;
  return result || a.practiceTitle.localeCompare(b.practiceTitle, 'zh-Hant') || a.userId - b.userId || a.practiceId - b.practiceId;
};

/**
 * 參與者明細（一列＝參與者 × 實踐）：
 * - firstCheckinDate：該實踐完整歷史第一筆打卡日，不受篩選影響；無打卡為 null（FR-018）
 * - checkinCount／reactionCount：實踐期間 ∩ 區間內的打卡（FR-015）
 * - receivedCommentCount／publishedCommentCount：FR-013 口徑，依留言送出日套區間
 */
const listParticipants = async (programId: number, cohortId: number, actor: number | AuthUser, query: CohortParticipantsQuery, now = new Date()) => {
  const viewer = toViewer(actor);
  const cohort = await assertCoach(programId, cohortId, viewer.id);
  const today = calendarDayIn(now, cohort.timezone);
  const data = await loadCohortPracticeData(cohortId, viewer);
  const scope = scopePractices(data.practices, query.practiceGroup);
  const range = resolveStatsRange(scope, query, today);
  const scopeIds = scope.map(practice => practice.id);
  const inRange = scopedCheckins(data.checkins, scope, range);
  const inRangeIds = inRange.map(checkin => checkin.id);
  const [users, enrollments, stats, reactions] = await Promise.all([
    prisma.users.findMany({ where: { id: { in: [...new Set(scope.map(practice => practice.userId))] } }, select: { id: true, nickname: true } }),
    prisma.cohort_enrollments.findMany({ where: { cohort_id: cohortId, user_id: { in: [...new Set(scope.map(practice => practice.userId))] } }, select: { user_id: true, email: true } }),
    scopeIds.length === 0 ? Promise.resolve([]) : prisma.entity_stats.findMany({ where: { entity_type: 'practice', entity_id: { in: scopeIds } }, select: { entity_id: true, view_count: true } }),
    inRangeIds.length === 0 ? Promise.resolve([]) : prisma.reactions.findMany({ where: { target_type: 'checkin', target_id: { in: inRangeIds } }, select: { target_id: true } })
  ]);
  const nicknameById = new Map(users.map(user => [user.id, user.nickname]));
  const emailById = new Map(enrollments.flatMap(row => (row.user_id === null ? [] : [[row.user_id, row.email] as const])));
  const viewsById = new Map(stats.map(row => [row.entity_id, row.view_count]));
  const practiceByCheckin = new Map(inRange.map(checkin => [checkin.id, checkin.practiceId]));
  const reactionsByPractice = countBy(reactions, row => String(practiceByCheckin.get(row.target_id)));
  const checkinsByPractice = countBy(inRange, checkin => String(checkin.practiceId));
  const firstDates = firstCheckinDates(data.checkins);
  const metrics = commentMetrics(data.comments, range, cohort.timezone);
  const search = query.search?.trim().toLowerCase() || null;

  const items = scope.map((practice): ParticipantRow => ({
    userId: practice.userId, nickname: nicknameById.get(practice.userId) ?? null, email: emailById.get(practice.userId) ?? null,
    practiceId: practice.id, practiceGroup: practiceGroupKey(practice), practiceTitle: practice.title,
    firstCheckinDate: firstDates.get(practice.id) ?? null,
    checkinCount: checkinsByPractice.get(String(practice.id)) ?? 0,
    receivedCommentCount: metrics.receivedByPractice.get(practice.id) ?? 0,
    publishedCommentCount: metrics.publishedByUser.get(practice.userId) ?? 0,
    viewCount: viewsById.get(practice.id) ?? 0,
    reactionCount: reactionsByPractice.get(String(practice.id)) ?? 0
  }))
    .filter(row => search === null || (row.nickname ?? '').toLowerCase().includes(search) || (row.email ?? '').toLowerCase().includes(search))
    .sort(compareRows(query.sort, query.order));

  return {
    range: { from: range.from, to: range.to, isDefault: range.isDefault, notStarted: range.notStarted, timezone: cohort.timezone },
    total: items.length,
    items
  };
};
export const cohortDashboardService = { get: getDashboard, listParticipants };
