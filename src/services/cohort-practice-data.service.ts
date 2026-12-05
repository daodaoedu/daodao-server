import type { AuthUser } from '../types/comment.types';
import { attributeVisibleComments, dateColumnDay, type AttributedComment, type StatsCheckin, type StatsPractice } from '../utils/cohort-practice-stats';
import { loggerService } from './logging/logger.service';
import { prisma } from './database/prisma.service';

/**
 * 燈塔統計共用資料讀取（儀表板、明細、成果共用同一組實踐／打卡／可見留言）。
 * 規則都在 utils/cohort-practice-stats.ts；這裡只負責把 DB 列轉成純資料。
 */

export interface LoadedPractice extends StatsPractice {
  status: string | null;
  /** practices.progress_percentage（詳情頁同一來源）；NULL 時為 null */
  progressPercentage: number | null;
  frequencyMinDays: number | null;
  frequencyMaxDays: number | null;
  durationDays: number | null;
  startDateValue: Date | null;
  endDateValue: Date | null;
}

export interface CohortPracticeData {
  practices: LoadedPractice[];
  checkins: StatsCheckin[];
  comments: AttributedComment[];
}

/** 讀取場次內所有未刪除實踐、其完整打卡，以及 viewer 可見並歸屬到實踐的留言（options.comments=false 時不讀留言） */
export const loadCohortPracticeData = async (cohortId: number, viewer: AuthUser, options: { comments?: boolean } = {}): Promise<CohortPracticeData> => {
  const rows = await prisma.practices.findMany({
    where: { cohort_id: cohortId, deleted_at: null },
    orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
    select: {
      id: true, user_id: true, template_id: true, title: true, start_date: true, end_date: true, status: true,
      progress_percentage: true, frequency_min_days: true, frequency_max_days: true, duration_days: true,
      practice_templates: { select: { title: true } }
    }
  });
  const practices: LoadedPractice[] = rows.map(row => ({
    id: row.id, userId: row.user_id, templateId: row.template_id, title: row.practice_templates?.title ?? row.title,
    startDate: dateColumnDay(row.start_date), endDate: dateColumnDay(row.end_date),
    status: row.status, progressPercentage: row.progress_percentage === null ? null : Number(row.progress_percentage),
    frequencyMinDays: row.frequency_min_days, frequencyMaxDays: row.frequency_max_days, durationDays: row.duration_days,
    startDateValue: row.start_date, endDateValue: row.end_date
  }));
  const invalid = practices.filter(p => p.startDate === null || p.endDate === null || p.startDate > p.endDate).map(p => p.id);
  if (invalid.length > 0) loggerService.warn('Cohort practices without a valid period are excluded from period statistics', { cohortId, practiceIds: invalid });
  if (practices.length === 0) return { practices, checkins: [], comments: [] };

  const practiceIds = practices.map(practice => practice.id);
  const checkinRows = await prisma.practice_checkins.findMany({
    where: { practice_id: { in: practiceIds } },
    select: { id: true, practice_id: true, user_id: true, checkin_date: true, created_at: true, mood: true, note: true }
  });
  const checkins: StatsCheckin[] = checkinRows.map(row => ({
    id: row.id, practiceId: row.practice_id, userId: row.user_id, checkinDate: row.checkin_date.toISOString().slice(0, 10),
    createdAt: row.created_at, mood: row.mood, noteLength: (row.note ?? '').length
  }));
  if (options.comments === false) return { practices, checkins, comments: [] };
  const checkinIds = checkins.map(checkin => checkin.id);
  const [commentRows, mentorRows] = await Promise.all([
    prisma.comments.findMany({
      where: { OR: [{ target_type: 'practice', target_id: { in: practiceIds } }, ...(checkinIds.length > 0 ? [{ target_type: 'checkin', target_id: { in: checkinIds } }] : [])] },
      select: { id: true, user_id: true, target_type: true, target_id: true, parent_id: true, visibility: true, created_at: true }
    }),
    viewer.role === '4' ? prisma.mentor_participants.findMany({ where: { mentor_id: viewer.id }, select: { participant_id: true } }) : Promise.resolve([])
  ]);
  const comments = attributeVisibleComments(
    practices, checkins,
    commentRows.map(row => ({ id: row.id, userId: row.user_id, targetType: row.target_type, targetId: row.target_id, parentId: row.parent_id, visibility: row.visibility, createdAt: row.created_at })),
    viewer, new Set(mentorRows.map(row => row.participant_id))
  );
  return { practices, checkins, comments };
};
