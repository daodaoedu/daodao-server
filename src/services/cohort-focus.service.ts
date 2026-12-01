import { ForbiddenError } from '../middleware/error.middleware';
import { prisma } from './database/prisma.service';
import { loggerService } from './logging/logger.service';
import { listVisiblePracticeCommentsBatch } from './practice-comment-feed.service';

/**
 * 今日焦點（daodao#576 FR-001～005、013、022）：以「參與者 × 實踐」為列，
 * 原因只有兩種事實：太久沒打卡（no_recent_checkin）或近期有進展（recent_progress）。
 * 全部以 practice_checkins.created_at 的原始時間計算經過時長。
 */

const HOUR = 3_600_000;
const NO_RECENT_THRESHOLD = 72 * HOUR;
const FIRST_CHECKIN_WINDOW = 72 * HOUR;
const BREAK_GAP = 72 * HOUR;
const RECENT_WINDOW = 24 * HOUR;
const MONTH = 720 * HOUR;

/** 場次封存：status 與 archived_at 任一成立即視為封存（封存動作兩者一起寫，PATCH 與舊資料可能只有其一） */
export const isCohortArchived = (cohort: { status: string | null; archived_at: Date | null }): boolean =>
  cohort.status === 'archived' || cohort.archived_at !== null;

export type FocusReason = 'no_recent_checkin' | 'recent_progress';
export type FocusEventKind = 'first_checkin' | 'return_after_break' | 'month_milestone';
export interface FocusCheckin { id: number; createdAt: Date; checkinDate: Date }
export interface FocusEvent { kind: FocusEventKind; checkinId: number; occurredAt: Date; firstCheckinAt: Date }
export interface FocusEvaluation {
  reason: FocusReason;
  lastCheckinAt: Date;
  lastCheckinDate: Date;
  hoursSinceLastCheckin: number;
  events: FocusEvent[];
  defaultCheckinId: number | null;
}

const byTimeThenId = (a: FocusCheckin, b: FocusCheckin): number => (a.createdAt.getTime() - b.createdAt.getTime()) || (a.id - b.id);

/**
 * 判定單一實踐是否進入焦點（純函式，now 可注入）
 * @param checkins - 該實踐的打卡（任意順序，created_at 必須有值）
 * @param now - 評估時間
 * @returns 進入焦點的原因與事件；不列時回 null
 */
export const evaluateFocusPractice = (checkins: FocusCheckin[], now: Date): FocusEvaluation | null => {
  if (checkins.length === 0) return null;
  const sorted = [...checkins].sort(byTimeThenId);
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const nowMs = now.getTime();
  const since = (c: FocusCheckin): number => nowMs - c.createdAt.getTime();
  const base = {
    lastCheckinAt: last.createdAt,
    lastCheckinDate: last.checkinDate,
    hoursSinceLastCheckin: Math.max(0, Math.floor(since(last) / HOUR))
  };
  if (since(last) > NO_RECENT_THRESHOLD) return { reason: 'no_recent_checkin', ...base, events: [], defaultCheckinId: null };

  const event = (kind: FocusEventKind, c: FocusCheckin): FocusEvent => ({ kind, checkinId: c.id, occurredAt: c.createdAt, firstCheckinAt: first.createdAt });
  const events: FocusEvent[] = [];
  if (sorted.length === 1 && since(first) <= FIRST_CHECKIN_WINDOW) events.push(event('first_checkin', first));
  for (let i = 1; i < sorted.length; i += 1) {
    const c = sorted[i];
    const gap = c.createdAt.getTime() - sorted[i - 1].createdAt.getTime();
    if (gap >= BREAK_GAP && since(c) <= RECENT_WINDOW) events.push(event('return_after_break', c));
  }
  if (since(first) >= MONTH) {
    const recent = sorted.filter(c => since(c) <= RECENT_WINDOW);
    if (recent.length > 0) events.push(event('month_milestone', recent[recent.length - 1]));
  }
  if (events.length === 0) return null;
  // 預設目標：最新事件；同時戳取 checkinId 較大者
  const defaultEvent = events.reduce((best, e) => {
    const diff = e.occurredAt.getTime() - best.occurredAt.getTime();
    return diff > 0 || (diff === 0 && e.checkinId > best.checkinId) ? e : best;
  });
  return { reason: 'recent_progress', ...base, events, defaultCheckinId: defaultEvent.checkinId };
};

/**
 * 依時區取得 now 當天的日期字串（YYYY-MM-DD）
 * @param now - 時間
 * @param timeZone - IANA 時區
 * @returns 日期字串
 */
export const localDate = (now: Date, timeZone: string): string => {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  } catch {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  }
};
const dateOnly = (value: Date | null): string | null => (value ? value.toISOString().slice(0, 10) : null);

/**
 * 取得場次今日焦點
 * @param programId - 方案 id
 * @param cohortId - 場次 id
 * @param actorId - 呼叫的帶領人
 * @param now - 評估時間（測試注入）
 * @returns 焦點列表
 */
const get = async (programId: number, cohortId: number, actorId: number, now = new Date()) => {
  const cohort = await prisma.cohorts.findFirst({
    where: { id: cohortId, program_id: programId, program: { organization: { status: 'active', organization_members: { some: { user_id: actorId } } } } },
    select: { id: true, status: true, archived_at: true, program: { select: { organization: { select: { timezone: true } } } } }
  });
  if (!cohort) throw new ForbiddenError('無權限查看此場次焦點');
  const timezone = cohort.program?.organization?.timezone || 'Asia/Taipei';
  const today = localDate(now, timezone);
  // 封存場次的實踐不再是進行中（FR-001／Q-002）：焦點為空，歷史與成果仍可讀
  if (isCohortArchived(cohort)) return { evaluatedAt: now, timezone, items: [] };

  const practices = await prisma.practices.findMany({
    where: {
      cohort_id: cohortId, deleted_at: null,
      status: 'active',
      users: { cohort_enrollments: { some: { cohort_id: cohortId, status: 'joined' } } }
    },
    select: {
      id: true, user_id: true, title: true, template_id: true, start_date: true, end_date: true,
      practice_templates: { select: { title: true } },
      users: { select: { nickname: true, contacts: { select: { photo_url: true } } } }
    }
  });
  const invalidPeriodIds: number[] = [];
  const active = practices.filter(p => {
    const start = p.start_date && Number.isFinite(p.start_date.getTime()) ? dateOnly(p.start_date) : null;
    const end = p.end_date && Number.isFinite(p.end_date.getTime()) ? dateOnly(p.end_date) : null;
    if (start === null || end === null || start > end) {
      invalidPeriodIds.push(p.id);
      return false;
    }
    return start <= today && today <= end;
  });
  // Match period statistics: identify bad legacy data without inventing unbounded dates.
  if (invalidPeriodIds.length > 0) {
    loggerService.warn('Cohort practices without a valid period are excluded from focus', { cohortId, practiceIds: invalidPeriodIds });
  }
  const checkins = active.length === 0 ? [] : await prisma.practice_checkins.findMany({
    where: { practice_id: { in: active.map(p => p.id) } },
    select: { id: true, practice_id: true, created_at: true, checkin_date: true }
  });
  const checkinsByPractice = new Map<number, FocusCheckin[]>();
  for (const c of checkins) {
    if (!c.created_at) continue; // 沒有原始時間無法計算經過時長
    const list = checkinsByPractice.get(c.practice_id) ?? [];
    list.push({ id: c.id, createdAt: c.created_at, checkinDate: c.checkin_date });
    checkinsByPractice.set(c.practice_id, list);
  }
  const evaluated = active.flatMap(p => {
    const evaluation = evaluateFocusPractice(checkinsByPractice.get(p.id) ?? [], now);
    return evaluation ? [{ practice: p, evaluation }] : [];
  });
  const feeds = await listVisiblePracticeCommentsBatch(evaluated.map(e => e.practice.id), { id: actorId });

  const items = evaluated.map(({ practice: p, evaluation }) => ({
    userId: p.user_id,
    nickname: p.users?.nickname ?? null,
    avatar: p.users?.contacts?.photo_url ?? null,
    practiceId: p.id,
    practiceTitle: p.practice_templates?.title ?? p.title,
    templateId: p.template_id,
    ...evaluation,
    commentCount: feeds.get(p.id)?.length ?? 0
  }));
  const latestEvent = (item: (typeof items)[number]): number => Math.max(...item.events.map(e => e.occurredAt.getTime()));
  items.sort((a, b) => {
    if (a.reason !== b.reason) return a.reason === 'no_recent_checkin' ? -1 : 1;
    const diff = a.reason === 'no_recent_checkin'
      ? a.lastCheckinAt.getTime() - b.lastCheckinAt.getTime()
      : latestEvent(b) - latestEvent(a);
    return diff || a.practiceId - b.practiceId;
  });
  return { evaluatedAt: now, timezone, items };
};
export const cohortFocusService = { get };
