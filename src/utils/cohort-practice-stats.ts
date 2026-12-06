/**
 * 燈塔統計共用規則（daodao#576 FR-013／FR-015／FR-016／FR-018／FR-027）：
 * - 打卡逐筆依「所屬實踐」的起訖日判斷，不以場次起訖裁切；使用者日期篩選與實踐期間取交集
 * - 預設區間由實踐期間推導（已開始：開始日～min(今天, 結束日)；全部未開始：預定期間並標示 notStarted）
 * - 模板層級以 template_id 分組，無模板者以 practiceId 分組；名稱只供顯示
 * - 留言依目標所屬實踐歸屬，日期篩選用留言實際送出時間（created_at）；created_at 為 NULL 的不進有日期的區間
 *
 * 這裡只放純函式；資料讀取見 cohort-practice-data.service.ts。
 */
import { canViewCommentSubject } from '../services/comment-visibility';
import type { AuthUser } from '../types/comment.types';

/** 統計用的實踐（日期皆為 YYYY-MM-DD 日曆日） */
export interface StatsPractice {
  id: number;
  userId: number;
  templateId: number | null;
  /** 顯示名稱：模板標題優先，否則實踐自己的標題 */
  title: string;
  startDate: string | null;
  endDate: string | null;
}

/** 統計用的打卡 */
export interface StatsCheckin {
  id: number;
  practiceId: number;
  userId: number;
  /** 打卡日（checkin_date，YYYY-MM-DD） */
  checkinDate: string;
  createdAt: Date | null;
  mood: string | null;
  noteLength: number;
}

/** 統計用的留言原始列（comments） */
export interface StatsCommentRow {
  id: number;
  userId: number;
  targetType: string;
  targetId: number;
  parentId: number | null;
  visibility: string | null;
  /** comments.created_at：無時區 TIMESTAMP、以 UTC 牆上時間寫入，Prisma 讀成正確的 UTC 時刻 */
  createdAt: Date | null;
}

/** 已確認可見、並歸屬到實踐的留言 */
export interface AttributedComment {
  id: number;
  authorId: number;
  practiceId: number;
  /** 目標實踐的擁有者（參與者） */
  ownerId: number;
  createdAt: Date | null;
}

export interface DateRange { from: string; to: string }

export interface ResolvedStatsRange extends DateRange {
  /** true＝沒有手動日期，使用實踐預設區間 */
  isDefault: boolean;
  /** true＝範圍內沒有任何已開始的實踐（顯示預定期間＋尚未開始） */
  notStarted: boolean;
}

export interface PracticeGroupOption {
  key: string;
  templateId: number | null;
  practiceId: number | null;
  title: string;
  startDate: string | null;
  endDate: string | null;
  practiceCount: number;
}

/** 呼叫者轉成留言可見性用的 viewer；只給 userId 時視為一般角色 */
export const toViewer = (actor: number | AuthUser): AuthUser => (typeof actor === 'number' ? { id: actor, role: '' } : actor);

/** 模板分組鍵：有模板 `template:<templateId>`，無模板 `practice:<practiceId>` */
export const practiceGroupKey = (practice: { id: number; templateId: number | null }): string =>
  practice.templateId !== null ? `template:${practice.templateId}` : `practice:${practice.id}`;

/** 實踐是否有有效起訖（開始日不晚於結束日）；無效者屬資料錯誤，不套用場次日期或虛構期間 */
export const hasValidPeriod = (practice: Pick<StatsPractice, 'startDate' | 'endDate'>): practice is StatsPractice & { startDate: string; endDate: string } =>
  practice.startDate !== null && practice.endDate !== null && practice.startDate <= practice.endDate;

/** 某時刻在指定時區的日曆日（YYYY-MM-DD） */
export const calendarDayIn = (value: Date, timezone: string): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(value);

/**
 * 日曆日所在週的週一（YYYY-MM-DD）；傳入組織時區的「今天」即得組織時區的本週起點（FR-017）
 * @param day - 日曆日 YYYY-MM-DD
 * @returns 同週週一
 */
export const weekStartDay = (day: string): string => {
  const value = new Date(`${day}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() - ((value.getUTCDay() + 6) % 7));
  return value.toISOString().slice(0, 10);
};

/** 某時刻在指定時區的小時（0–23） */
export const hourIn = (value: Date, timezone: string): number =>
  Number(new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: '2-digit', hourCycle: 'h23' }).format(value));

/** DATE 欄位（Prisma 讀成 UTC 午夜）轉日曆日 */
export const dateColumnDay = (value: Date | null | undefined): string | null => (value ? value.toISOString().slice(0, 10) : null);

/** 日曆日加減天數 */
export const shiftDay = (value: string, days: number): string =>
  new Date(new Date(`${value}T00:00:00.000Z`).getTime() + days * 86_400_000).toISOString().slice(0, 10);

const minOf = (values: string[]): string => values.reduce((a, b) => (b < a ? b : a));
const maxOf = (values: string[]): string => values.reduce((a, b) => (b > a ? b : a));

/**
 * FR-016 統計區間：
 * - 無手動日期：已開始實踐的 開始日～min(今天, 結束日) 的聯集外框；全部未開始時用預定期間並標示 notStarted
 * - 手動日期：缺的一端用預設補；再與範圍內實踐期間外框取交集（TP-018）；結果保證 from ≤ to（不產生反向區間）
 */
export const resolveStatsRange = (practices: StatsPractice[], query: { from?: string; to?: string }, today: string): ResolvedStatsRange => {
  const valid = practices.filter(hasValidPeriod);
  const started = valid.filter(practice => practice.startDate <= today);
  let defaults: DateRange;
  if (started.length > 0) {
    defaults = { from: minOf(started.map(p => p.startDate)), to: maxOf(started.map(p => (p.endDate < today ? p.endDate : today))) };
  } else if (valid.length > 0) {
    defaults = { from: minOf(valid.map(p => p.startDate)), to: maxOf(valid.map(p => p.endDate)) };
  } else {
    defaults = { from: today, to: today };
  }
  const notStarted = started.length === 0 && valid.length > 0;
  let from = query.from ?? defaults.from;
  let to = query.to ?? defaults.to;
  if (from > to) {
    if (query.from && !query.to) to = from;
    else from = to;
  }
  // TP-018：手動篩選取有效交集——回傳區間裁到範圍內實踐期間的外框，畫面顯示與實際計算一致；完全沒有交集時保留原值（結果為空）
  if ((query.from || query.to) && valid.length > 0) {
    const clippedFrom = maxOf([from, minOf(valid.map(p => p.startDate))]);
    const clippedTo = minOf([to, maxOf(valid.map(p => p.endDate))]);
    if (clippedFrom <= clippedTo) {
      from = clippedFrom;
      to = clippedTo;
    }
  }
  return { from, to, isDefault: !query.from && !query.to, notStarted };
};

/** 實踐在統計區間內的有效視窗＝實踐起訖 ∩ 區間；無效期間或無交集回 null */
export const effectiveWindow = (practice: StatsPractice, range: DateRange): DateRange | null => {
  if (!hasValidPeriod(practice)) return null;
  const from = practice.startDate > range.from ? practice.startDate : range.from;
  const to = practice.endDate < range.to ? practice.endDate : range.to;
  return from <= to ? { from, to } : null;
};

/** 打卡是否落在所屬實踐期間內（不看使用者篩選） */
export const isWithinPracticePeriod = (checkin: Pick<StatsCheckin, 'checkinDate'>, practice: StatsPractice): boolean =>
  hasValidPeriod(practice) && checkin.checkinDate >= practice.startDate && checkin.checkinDate <= practice.endDate;

/** 打卡是否計入：落在「所屬實踐期間 ∩ 統計區間」 */
export const isCheckinInScope = (checkin: Pick<StatsCheckin, 'checkinDate'>, practice: StatsPractice, range: DateRange): boolean => {
  const window = effectiveWindow(practice, range);
  return window !== null && checkin.checkinDate >= window.from && checkin.checkinDate <= window.to;
};

/** 依區間篩出計入的打卡（practice 找不到的打卡不計） */
export const scopedCheckins = <T extends StatsCheckin>(checkins: T[], practices: StatsPractice[], range: DateRange): T[] => {
  const byId = new Map(practices.map(practice => [practice.id, practice]));
  return checkins.filter(checkin => {
    const practice = byId.get(checkin.practiceId);
    return practice !== undefined && isCheckinInScope(checkin, practice, range);
  });
};

/** FR-018 首次打卡日：該實踐完整歷史的最早 checkin_date，不受篩選影響；無打卡則不在 Map 內 */
export const firstCheckinDates = (checkins: Array<Pick<StatsCheckin, 'practiceId' | 'checkinDate'>>): Map<number, string> => {
  const result = new Map<number, string>();
  for (const checkin of checkins) {
    const current = result.get(checkin.practiceId);
    if (current === undefined || checkin.checkinDate < current) result.set(checkin.practiceId, checkin.checkinDate);
  }
  return result;
};

/**
 * FR-027 篩選選項：同一 templateId 合併、無模板者各自一項；同名不同 id 分開。
 * 已綁定但尚無學員實踐的模板也列出（期間用綁定設定）。期間＝組內有效實踐的最早開始～最晚結束。
 */
export const practiceGroupOptions = (
  practices: StatsPractice[],
  bindings: Array<{ templateId: number; title: string; startDate: string | null; endDate: string | null }> = []
): PracticeGroupOption[] => {
  const options = new Map<string, PracticeGroupOption & { starts: string[]; ends: string[] }>();
  for (const binding of bindings) {
    const key = `template:${binding.templateId}`;
    if (options.has(key)) continue;
    options.set(key, { key, templateId: binding.templateId, practiceId: null, title: binding.title, startDate: binding.startDate, endDate: binding.endDate, practiceCount: 0, starts: [], ends: [] });
  }
  for (const practice of practices) {
    const key = practiceGroupKey(practice);
    const option = options.get(key) ?? { key, templateId: practice.templateId, practiceId: practice.templateId === null ? practice.id : null, title: practice.title, startDate: null, endDate: null, practiceCount: 0, starts: [], ends: [] };
    option.practiceCount += 1;
    if (hasValidPeriod(practice)) { option.starts.push(practice.startDate); option.ends.push(practice.endDate); }
    options.set(key, option);
  }
  return [...options.values()].map(({ starts, ends, ...option }) => ({
    ...option,
    startDate: starts.length > 0 ? minOf(starts) : option.startDate,
    endDate: ends.length > 0 ? maxOf(ends) : option.endDate
  }));
};

/**
 * 依既有留言可見性（comment-visibility.ts，viewer＝呼叫的帶領人）過濾，並把每則留言歸屬到目標實踐：
 * 實踐留言歸該實踐；打卡留言歸打卡所屬實踐。回覆只在父留言為同目標的可見頂層留言時計入（與留言樹一致）。
 * 每則留言只出現一次（以 comments.id 為準）。
 */
export const attributeVisibleComments = (
  practices: Array<Pick<StatsPractice, 'id' | 'userId'>>,
  checkins: Array<Pick<StatsCheckin, 'id' | 'practiceId'>>,
  comments: StatsCommentRow[],
  viewer: AuthUser,
  mentorParticipantIds: ReadonlySet<number> = new Set()
): AttributedComment[] => {
  const ownerByPractice = new Map(practices.map(practice => [practice.id, practice.userId]));
  const practiceByCheckin = new Map(checkins.map(checkin => [checkin.id, checkin.practiceId]));
  const byId = new Map(comments.map(comment => [comment.id, comment]));
  const practiceOf = (comment: StatsCommentRow): number | undefined =>
    comment.targetType === 'practice' ? (ownerByPractice.has(comment.targetId) ? comment.targetId : undefined)
      : comment.targetType === 'checkin' ? practiceByCheckin.get(comment.targetId) : undefined;
  const visible = (comment: StatsCommentRow, ownerId: number): boolean =>
    canViewCommentSubject({ user_id: comment.userId, visibility: comment.visibility }, viewer, ownerId, mentorParticipantIds);
  const seen = new Set<number>();
  const result: AttributedComment[] = [];
  for (const comment of comments) {
    if (seen.has(comment.id)) continue;
    const practiceId = practiceOf(comment);
    if (practiceId === undefined) continue;
    const ownerId = ownerByPractice.get(practiceId);
    if (ownerId === undefined || !visible(comment, ownerId)) continue;
    if (comment.parentId !== null) {
      const parent = byId.get(comment.parentId);
      if (!parent || parent.parentId !== null || parent.targetType !== comment.targetType || parent.targetId !== comment.targetId || !visible(parent, ownerId)) continue;
    }
    seen.add(comment.id);
    result.push({ id: comment.id, authorId: comment.userId, practiceId, ownerId, createdAt: comment.createdAt });
  }
  return result;
};

/** 留言是否落在日期區間（依實際送出時間，組織時區）；range=null 代表完整歷史 */
export const isCommentInRange = (comment: Pick<AttributedComment, 'createdAt'>, range: DateRange | null, timezone: string): boolean => {
  if (range === null) return true;
  if (comment.createdAt === null) return false;
  const day = calendarDayIn(comment.createdAt, timezone);
  return day >= range.from && day <= range.to;
};

export interface CommentMetrics {
  /** 收到留言：參與者 × 實踐，該實踐下全部可見留言（實踐留言＋打卡留言＋回覆，所有作者） */
  receivedByPractice: Map<number, number>;
  /** 發表留言：以人計，在本場次其他成員的實踐／打卡下發表的可見留言與回覆，不含自己實踐下的 */
  publishedByUser: Map<number, number>;
  /** 場次總數：按留言本體去重 */
  total: number;
}

/** FR-013 留言指標口徑（comments 必須先經 attributeVisibleComments） */
export const commentMetrics = (comments: AttributedComment[], range: DateRange | null, timezone: string): CommentMetrics => {
  const receivedByPractice = new Map<number, number>();
  const publishedByUser = new Map<number, number>();
  const ids = new Set<number>();
  for (const comment of comments) {
    if (!isCommentInRange(comment, range, timezone)) continue;
    ids.add(comment.id);
    receivedByPractice.set(comment.practiceId, (receivedByPractice.get(comment.practiceId) ?? 0) + 1);
    if (comment.authorId !== comment.ownerId) publishedByUser.set(comment.authorId, (publishedByUser.get(comment.authorId) ?? 0) + 1);
  }
  return { receivedByPractice, publishedByUser, total: ids.size };
};
