/**
 * 實踐總結頁服務（daodao#598）
 *
 * - 本人：看完整打卡、統計、兩題私人回顧與分享設定
 * - 訪客：實踐已結束且 summary_public=true 才可讀；伺服器端移除本人隱藏的照片／打卡文字，
 *   永不回傳 reflection / nextIntent / 隱藏清單等私人欄位
 */

import { Prisma } from '../../generated/prisma';
import { prisma } from './database/prisma.service';
import { loggerService } from './logging/logger.service';
import { AppError, BadRequestError, ForbiddenError, NotFoundError } from '../middleware/error.middleware';
import { createSuccessResponse } from '../utils/response-helper';
import { checkHasPassedEndDate } from '../utils/practice-status';
import type { ApiSuccessResponse } from '../types/api-response.types';
import type {
  PatchSummarySettingsRequest,
  PracticeSummaryCheckin,
  PracticeSummaryResponse,
  PracticeSummaryStats
} from '../validators/practice.validators';

const CHECKIN_ENTITY_TYPE = 'practice_checkin';
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** 本人開啟尚未結束實踐的總結時回 409，details.reason 供前端導回實踐詳情 */
export const PRACTICE_NOT_ENDED_REASON = 'PRACTICE_NOT_ENDED';

/** 實踐尚未結束（僅對本人揭露；訪客一律 404） */
export class PracticeNotEndedError extends AppError {
  /** @param message 錯誤訊息 */
  constructor(message = '實踐尚未結束，還不能查看總結') {
    super(message, 409, { reason: PRACTICE_NOT_ENDED_REASON });
  }
}

/** 判斷實踐是否已結束所需欄位 */
export interface PracticeEndInfo {
  status: string | null;
  end_date: Date | null;
  created_at: Date | null;
  duration_days: number | null;
}

/**
 * 實踐是否已結束（可看總結）
 * 與 f2e use-check-in-status 一致：status=completed，或結束日（Asia/Taipei）已過；草稿永遠不算結束。
 * @param practice 實踐狀態與日期欄位
 * @param hasPassedEndDate 結束日判斷（測試可注入）
 */
export function isPracticeEnded(
  practice: PracticeEndInfo,
  hasPassedEndDate: typeof checkHasPassedEndDate = checkHasPassedEndDate
): boolean {
  if (practice.status === 'completed') return true;
  if (practice.status === 'draft') return false;
  return hasPassedEndDate(practice.end_date, {
    createdAt: practice.created_at,
    durationDays: practice.duration_days
  });
}

/**
 * 把 JSONB 欄位轉成整數 ID 陣列（忽略非整數值）
 * @param value JSONB 欄位值
 */
export function toCheckinIdList(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value
    .map(v => (typeof v === 'string' ? Number(v) : v))
    .filter((v): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0);
}

/**
 * 依本人的隱藏設定產生訪客版打卡清單
 * - 隱藏照片 → imageUrls 清空；隱藏文字 → note 為 null
 * - 因隱藏而沒有任何照片與文字可顯示的打卡整筆排除（不出現在日曆當日內容與「印象深刻的瞬間」）
 * - 本人沒有隱藏任何內容的打卡（即使原本就只有心情）保留
 * @param checkins 本人版完整打卡
 * @param hiddenPhotoIds 隱藏照片的打卡 ID
 * @param hiddenNoteIds 隱藏文字的打卡 ID
 */
export function filterCheckinsForVisitor(
  checkins: PracticeSummaryCheckin[],
  hiddenPhotoIds: number[],
  hiddenNoteIds: number[]
): PracticeSummaryCheckin[] {
  const hiddenPhotos = new Set(hiddenPhotoIds);
  const hiddenNotes = new Set(hiddenNoteIds);
  const result: PracticeSummaryCheckin[] = [];
  for (const checkin of checkins) {
    const hidePhoto = hiddenPhotos.has(checkin.id);
    const hideNote = hiddenNotes.has(checkin.id);
    const imageUrls = hidePhoto ? [] : checkin.imageUrls;
    const note = hideNote ? null : checkin.note;
    const somethingHidden = (hidePhoto && checkin.imageUrls.length > 0) || (hideNote && !!checkin.note);
    if (somethingHidden && imageUrls.length === 0 && !note) continue;
    result.push({ ...checkin, imageUrls, note });
  }
  return result;
}

/**
 * 計算總結統計（使用完整打卡，不受訪客隱藏設定影響）
 * @param checkins 完整打卡
 * @param startDate 開始日
 * @param endDate 結束日
 * @param durationDays 期間天數（無開始／結束日時的後備）
 */
export function computeSummaryStats(
  checkins: PracticeSummaryCheckin[],
  startDate: Date | null,
  endDate: Date | null,
  durationDays: number | null
): PracticeSummaryStats {
  const moodCounts: Record<string, number> = {};
  const tagCounts = new Map<string, number>();
  const days = new Set<string>();
  for (const checkin of checkins) {
    days.add(checkin.checkinDate);
    if (checkin.mood) moodCounts[checkin.mood] = (moodCounts[checkin.mood] ?? 0) + 1;
    for (const tag of checkin.tags) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
  }
  const practiceDays = startDate && endDate
    ? Math.round((endDate.getTime() - startDate.getTime()) / MS_PER_DAY) + 1
    : (durationDays ?? null);
  return {
    checkinCount: checkins.length,
    checkinDays: days.size,
    practiceDays,
    moodCounts,
    tagFrequencies: Array.from(tagCounts, ([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
  };
}

/**
 * Date（@db.Date）轉 YYYY-MM-DD
 * @param date 日期
 */
function toDateString(date: Date | null): string | null {
  return date ? date.toISOString().split('T')[0] : null;
}

/**
 * 取得實踐總結頁資料
 * - 本人：已結束才可看（未結束回 409 PRACTICE_NOT_ENDED）
 * - 訪客／非本人：已結束且 summary_public 才 200，否則 404（不揭露是否存在）
 * @param practiceId 實踐內部 ID
 * @param viewerId 登入者內部 ID（未登入為 undefined）
 */
export async function getPracticeSummary(
  practiceId: number,
  viewerId?: number
): Promise<ApiSuccessResponse<PracticeSummaryResponse>> {
  const practice = await prisma.practices.findUnique({
    where: { id: practiceId },
    select: {
      external_id: true,
      user_id: true,
      title: true,
      status: true,
      start_date: true,
      end_date: true,
      duration_days: true,
      created_at: true,
      deleted_at: true,
      expected_outcome: true,
      expected_outcome_shared: true,
      reflection: true,
      next_intent: true,
      summary_public: true,
      summary_hidden_photo_checkin_ids: true,
      summary_hidden_note_checkin_ids: true,
      summary_first_viewed_at: true,
      users: { select: { external_id: true, nickname: true, contacts: { select: { photo_url: true } } } },
      cohorts: {
        select: {
          display_name: true,
          program: { select: { organization: { select: { name: true } } } }
        }
      }
    }
  });

  if (!practice || practice.deleted_at !== null) {
    throw new NotFoundError('找不到這份實踐總結');
  }

  const isOwner = viewerId !== undefined && viewerId === practice.user_id;
  const ended = isPracticeEnded(practice);

  if (!isOwner && (!ended || !practice.summary_public)) {
    throw new NotFoundError('找不到這份實踐總結');
  }
  if (isOwner && !ended) {
    throw new PracticeNotEndedError();
  }

  const rows = await prisma.practice_checkins.findMany({
    where: { practice_id: practiceId },
    orderBy: [{ checkin_date: 'asc' }, { id: 'asc' }],
    select: { id: true, checkin_date: true, mood: true, note: true, image_urls: true, created_at: true }
  });

  const tagMap = new Map<number, string[]>();
  if (rows.length > 0) {
    const entityTags = await prisma.entity_tags.findMany({
      where: { entity_type: CHECKIN_ENTITY_TYPE, entity_id: { in: rows.map(r => r.id) } },
      include: { tags: { select: { name: true } } }
    });
    for (const et of entityTags) {
      const list = tagMap.get(et.entity_id) ?? [];
      list.push(et.tags.name);
      tagMap.set(et.entity_id, list);
    }
  }

  const allCheckins: PracticeSummaryCheckin[] = rows.map(row => ({
    id: row.id,
    checkinDate: row.checkin_date.toISOString().split('T')[0],
    mood: (row.mood ?? null) as PracticeSummaryCheckin['mood'],
    note: row.note || null,
    imageUrls: row.image_urls ?? [],
    tags: tagMap.get(row.id) ?? [],
    createdAt: (row.created_at ?? new Date()).toISOString()
  }));

  const hiddenPhotoCheckinIds = toCheckinIdList(practice.summary_hidden_photo_checkin_ids);
  const hiddenNoteCheckinIds = toCheckinIdList(practice.summary_hidden_note_checkin_ids);
  const showExpectedOutcome = isOwner || practice.expected_outcome_shared;

  const response: PracticeSummaryResponse = {
    viewer: isOwner ? 'owner' : 'visitor',
    practice: {
      id: practice.external_id ?? '',
      title: practice.title,
      startDate: toDateString(practice.start_date),
      endDate: toDateString(practice.end_date),
      status: practice.status ?? 'completed',
      expectedOutcome: showExpectedOutcome ? (practice.expected_outcome ?? null) : null,
      cohortName: practice.cohorts?.display_name ?? null,
      organizationName: practice.cohorts?.program?.organization?.name ?? null,
      owner: {
        id: practice.users.external_id ?? '',
        name: practice.users.nickname || 'Unknown User',
        avatar: practice.users.contacts?.photo_url ?? null
      }
    },
    stats: computeSummaryStats(allCheckins, practice.start_date, practice.end_date, practice.duration_days),
    checkins: isOwner
      ? allCheckins
      : filterCheckinsForVisitor(allCheckins, hiddenPhotoCheckinIds, hiddenNoteCheckinIds),
    ...(isOwner ? {
      owner: {
        reflection: practice.reflection ?? null,
        nextIntent: practice.next_intent ?? null,
        summaryPublic: practice.summary_public,
        hiddenPhotoCheckinIds,
        hiddenNoteCheckinIds,
        hasViewedSummary: practice.summary_first_viewed_at !== null
      }
    } : {})
  };

  return createSuccessResponse(response);
}

/**
 * 讀取實踐並確認為本人且已結束（供寫入端點使用）
 * @param practiceId 實踐內部 ID
 * @param userId 登入者內部 ID
 */
async function loadOwnedEndedPractice(practiceId: number, userId: number): Promise<void> {
  const practice = await prisma.practices.findUnique({
    where: { id: practiceId },
    select: { user_id: true, deleted_at: true, status: true, end_date: true, created_at: true, duration_days: true }
  });
  if (!practice || practice.deleted_at !== null) {
    throw new NotFoundError('實踐不存在');
  }
  if (practice.user_id !== userId) {
    throw new ForbiddenError('只有實踐擁有者可以設定總結');
  }
  if (!isPracticeEnded(practice)) {
    throw new PracticeNotEndedError();
  }
}

/**
 * 更新總結分享設定（僅本人、僅已結束）
 * 隱藏清單為整批取代；所有 ID 須屬於此實踐，否則 400
 * @param practiceId 實踐內部 ID
 * @param userId 登入者內部 ID
 * @param input 設定內容
 */
export async function updateSummarySettings(
  practiceId: number,
  userId: number,
  input: PatchSummarySettingsRequest
): Promise<ApiSuccessResponse<{ summaryPublic: boolean; hiddenPhotoCheckinIds: number[]; hiddenNoteCheckinIds: number[] }>> {
  await loadOwnedEndedPractice(practiceId, userId);

  const photoIds = input.hiddenPhotoCheckinIds ? Array.from(new Set(input.hiddenPhotoCheckinIds)) : undefined;
  const noteIds = input.hiddenNoteCheckinIds ? Array.from(new Set(input.hiddenNoteCheckinIds)) : undefined;
  const idsToCheck = Array.from(new Set([...(photoIds ?? []), ...(noteIds ?? [])]));
  if (idsToCheck.length > 0) {
    const validCount = await prisma.practice_checkins.count({
      where: { practice_id: practiceId, id: { in: idsToCheck } }
    });
    if (validCount !== idsToCheck.length) {
      throw new BadRequestError('部分打卡紀錄不屬於此實踐');
    }
  }

  const data: Prisma.practicesUpdateInput = {
    ...(input.summaryPublic !== undefined ? { summary_public: input.summaryPublic } : {}),
    ...(photoIds ? { summary_hidden_photo_checkin_ids: photoIds } : {}),
    ...(noteIds ? { summary_hidden_note_checkin_ids: noteIds } : {}),
    updated_at: new Date()
  };

  const updated = await prisma.practices.update({
    where: { id: practiceId },
    data,
    select: { summary_public: true, summary_hidden_photo_checkin_ids: true, summary_hidden_note_checkin_ids: true }
  });

  loggerService.info('Practice summary settings updated', { practiceId, userId });

  return createSuccessResponse({
    summaryPublic: updated.summary_public,
    hiddenPhotoCheckinIds: toCheckinIdList(updated.summary_hidden_photo_checkin_ids),
    hiddenNoteCheckinIds: toCheckinIdList(updated.summary_hidden_note_checkin_ids)
  });
}

/**
 * 記錄本人第一次開啟總結；只有第一次（跨裝置）回 shouldCelebrate=true
 * 以條件式 UPDATE 保證並發時只有一個請求成功
 * @param practiceId 實踐內部 ID
 * @param userId 登入者內部 ID
 */
export async function recordSummaryFirstView(
  practiceId: number,
  userId: number
): Promise<ApiSuccessResponse<{ shouldCelebrate: boolean }>> {
  await loadOwnedEndedPractice(practiceId, userId);

  const { count } = await prisma.practices.updateMany({
    where: { id: practiceId, user_id: userId, summary_first_viewed_at: null },
    data: { summary_first_viewed_at: new Date() }
  });

  return createSuccessResponse({ shouldCelebrate: count > 0 });
}
