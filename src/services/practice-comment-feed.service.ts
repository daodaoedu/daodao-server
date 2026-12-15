import type { Prisma } from '../../generated/prisma';
import { canViewCommentSubject } from './comment-visibility';
import { toAuthorRoleView, type CommentAuthorRoleView } from './comment-author-role';
import { prisma } from './database/prisma.service';

/**
 * 燈塔帶領人看到的「參與者 × 實踐」整合留言紀錄（daodao#576 FR-006、FR-013）。
 * 焦點角標（commentCount）與抽屜列表都用同一個函式，保證兩者口徑一致。
 *
 * 來源：
 * - A：comments（實踐留言、該實踐所有打卡的留言，以及它們的回覆）
 * - B：cohort_messages（燈塔送出的紀錄）。有 comment_id 時與 A 的那則以 comment 為準去重、標 source=lighthouse；
 *   comment_id 為 NULL 的舊資料單獨成一筆。
 */

export type PracticeCommentSource = 'practice' | 'checkin' | 'lighthouse';
export interface PracticeCommentFeedItem {
  /** 'c:<commentId>' 或 'm:<messageId>'，避免不同來源同數字 id 誤合併 */
  id: string;
  commentId: number | null;
  messageId: number | null;
  source: PracticeCommentSource;
  practiceId: number;
  checkinId: number | null;
  parentId: number | null;
  visibility: 'public' | 'private' | null;
  body: string;
  senderUserId: number | null;
  senderNickname: string | null;
  sentAt: Date | null;
  authorRole: CommentAuthorRoleView;
  /** 打卡留言的目標打卡已刪除時為 false（仍保留 checkinId，不改成實踐留言） */
  targetAvailable: boolean;
}

/** 呼叫端必須已用 assertCoach 驗證 viewer 是該場次組織的有效成員 */
export interface CoachViewer { id: number }

type FeedDb = Pick<Prisma.TransactionClient, 'practices' | 'practice_checkins' | 'comments' | 'cohort_messages' | 'users' | 'mentor_participants' | 'practice_checkin_subjects'>;

const commentSelect = {
  id: true, user_id: true, target_id: true, target_type: true, visibility: true, parent_id: true,
  content: true, created_at: true, author_role: true, users: { select: { nickname: true } }
} as const;
type FeedComment = Prisma.commentsGetPayload<{ select: typeof commentSelect }>;
const messageSelect = {
  id: true, practice_id: true, recipient_user_id: true, sender_user_id: true, checkin_id: true, original_checkin_id: true, comment_id: true,
  body: true, sent_at: true, sender: { select: { nickname: true } }
} as const;
type FeedMessage = Prisma.cohort_messagesGetPayload<{ select: typeof messageSelect }>;

/**
 * 把一則 comment 轉成整合紀錄的一筆
 * @param comment - comments 列
 * @param practiceId - 所屬實踐
 * @param linkedMessageId - 若被 cohort_messages 連結則為該訊息 id
 * @param targetAvailable - 打卡留言的目標打卡是否仍存在
 * @returns 整合紀錄項目
 */
export const toCommentFeedItem = (comment: FeedComment, practiceId: number, linkedMessageId: number | null, targetAvailable: boolean): PracticeCommentFeedItem => ({
  id: `c:${comment.id}`,
  commentId: comment.id,
  messageId: linkedMessageId,
  source: linkedMessageId !== null ? 'lighthouse' : comment.target_type === 'checkin' ? 'checkin' : 'practice',
  practiceId,
  checkinId: comment.target_type === 'checkin' ? comment.target_id : null,
  parentId: comment.parent_id,
  visibility: comment.visibility === 'public' || comment.visibility === 'private' ? comment.visibility : null,
  body: comment.content,
  senderUserId: comment.user_id,
  senderNickname: comment.users?.nickname ?? null,
  // comments.created_at 是無時區 TIMESTAMP、以 UTC 牆上時間寫入，Prisma 讀出即正確的 UTC instant；NULL 保持 null
  sentAt: comment.created_at ?? null,
  authorRole: toAuthorRoleView(comment.author_role),
  targetAvailable
});

/**
 * 沒有對應 comment 的舊燈塔訊息。authorRole 直接給 coach：cohort_messages 只能由送出當下通過
 * assertCoach 的組織成員寫入，這是「留言當時身分」的可信證據，不是用現今角色推定。
 * @param message - cohort_messages 列
 * @param practiceId - 所屬實踐
 * @param targetAvailable - 指定的打卡是否仍存在
 * @returns 整合紀錄項目
 */
export const toMessageFeedItem = (message: Omit<FeedMessage, 'original_checkin_id'> & { original_checkin_id?: number | null }, practiceId: number, targetAvailable: boolean): PracticeCommentFeedItem => ({
  id: `m:${message.id}`,
  commentId: null,
  messageId: message.id,
  source: 'lighthouse',
  practiceId,
  checkinId: message.checkin_id ?? message.original_checkin_id ?? null,
  parentId: null,
  visibility: null,
  body: message.body,
  senderUserId: message.sender_user_id,
  senderNickname: message.sender?.nickname ?? null,
  sentAt: message.sent_at ?? null,
  authorRole: 'coach',
  targetAvailable
});

/**
 * 依 sentAt 新到舊、缺日期排最後、再以 id 新到舊（穩定）
 * @param a - 項目 a
 * @param b - 項目 b
 * @returns 排序值
 */
export const compareFeedItems = (a: PracticeCommentFeedItem, b: PracticeCommentFeedItem): number => {
  if (a.sentAt && b.sentAt && a.sentAt.getTime() !== b.sentAt.getTime()) return b.sentAt.getTime() - a.sentAt.getTime();
  if (a.sentAt && !b.sentAt) return -1;
  if (!a.sentAt && b.sentAt) return 1;
  const numA = a.commentId ?? a.messageId ?? 0;
  const numB = b.commentId ?? b.messageId ?? 0;
  if (numA !== numB) return numB - numA;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
};

/**
 * 批次取得多個實踐的可見整合留言（焦點列表用來算 commentCount）
 * @param practiceIds - 實踐 id
 * @param viewer - 已驗證的帶領人
 * @param db - prisma client 或 transaction client
 * @returns practiceId → 依時間新到舊的項目
 */
export const listVisiblePracticeCommentsBatch = async (practiceIds: number[], viewer: CoachViewer, db: FeedDb = prisma): Promise<Map<number, PracticeCommentFeedItem[]>> => {
  const ids = [...new Set(practiceIds)];
  const result = new Map<number, PracticeCommentFeedItem[]>(ids.map(id => [id, []]));
  if (ids.length === 0) return result;
  const [practices, checkins, rawMessages, viewerUser] = await Promise.all([
    db.practices.findMany({ where: { id: { in: ids } }, select: { id: true, user_id: true } }),
    db.practice_checkins.findMany({ where: { practice_id: { in: ids } }, select: { id: true, practice_id: true, user_id: true } }),
    db.cohort_messages.findMany({ where: { practice_id: { in: ids } }, select: messageSelect }),
    db.users.findUnique({ where: { id: viewer.id }, select: { role_id: true } })
  ]);
  // Read live targets before retained subjects: parallel READ COMMITTED snapshots
  // could both miss a target deleted atomically between the two reads.
  const deletedSubjects = await db.practice_checkin_subjects.findMany({ where: { practice_id: { in: ids } } });
  // Match the general comments API using current server-side identity, never a caller role hint.
  const trustedViewer = { id: viewer.id, role: String(viewerUser?.role_id ?? '') };
  const relations = trustedViewer.role === '4'
    ? await db.mentor_participants.findMany({ where: { mentor_id: viewer.id }, select: { participant_id: true } })
    : [];
  const mentorParticipantIds = new Set((relations ?? []).map(relation => relation.participant_id));
  const ownerOf = new Map(practices.map(p => [p.id, p.user_id]));
  const checkinPractice = new Map(checkins.map(c => [c.id, c.practice_id]));
  // Historical association is not live availability or an access grant.
  const subjectPractice = new Map(checkins.map(c => [c.id, c.practice_id]));
  const subjectOwner = new Map(checkins.map(c => [c.id, c.user_id]));
  // Retained subjects were read later and authoritatively prove deletion. Never
  // let an older live snapshot restore availability or stale owner privileges.
  for (const c of deletedSubjects ?? []) {
    subjectPractice.set(c.checkin_id, c.practice_id);
    subjectOwner.set(c.checkin_id, c.subject_owner_user_id);
    checkinPractice.delete(c.checkin_id);
  }
  // 只取寄給實踐擁有者的燈塔紀錄
  const messages = rawMessages.filter(m => m.practice_id !== null && ownerOf.get(m.practice_id) === m.recipient_user_id);
  const linkedIds = messages.flatMap(m => (m.comment_id !== null ? [m.comment_id] : []));
  const comments = await db.comments.findMany({
    where: {
      OR: [
        { target_type: 'practice', target_id: { in: ids } },
        { target_type: 'checkin', target_id: { in: [...subjectPractice.keys()] } },
        // 連結的留言與其回覆另外撈：目標打卡已刪除時，上面兩個條件找不到它們
        { id: { in: linkedIds } },
        { parent_id: { in: linkedIds } }
      ]
    },
    select: commentSelect
  });
  const byId = new Map(comments.map(c => [c.id, c]));
  const linkedMessage = new Map<number, FeedMessage>();
  for (const m of messages) if (m.comment_id !== null && byId.has(m.comment_id)) linkedMessage.set(m.comment_id, m);

  /** comment 所屬實踐：被連結 → 訊息的實踐；否則依 target 推得 */
  const practiceOfTopLevel = (c: FeedComment): number | undefined => {
    const message = linkedMessage.get(c.id);
    if (message?.practice_id != null) return message.practice_id;
    if (c.target_type === 'practice') return ownerOf.has(c.target_id) ? c.target_id : undefined;
    if (c.target_type === 'checkin') return subjectPractice.get(c.target_id);
    return undefined;
  };
  /** 頂層留言可見性：燈塔連結的留言沿用燈塔規則（有效組織成員可讀），其餘用一般留言權限 */
  const targetOwner = (c: FeedComment, practiceId: number): number =>
    c.target_type === 'checkin' ? subjectOwner.get(c.target_id) ?? -1 : ownerOf.get(practiceId) ?? -1;
  const topLevelVisible = (c: FeedComment, practiceId: number): boolean =>
    linkedMessage.has(c.id) || canViewCommentSubject(c, trustedViewer, targetOwner(c, practiceId), mentorParticipantIds);
  const targetAvailable = (c: FeedComment, practiceId: number): boolean =>
    c.target_type !== 'checkin' || checkinPractice.get(c.target_id) === practiceId;

  const push = (practiceId: number, item: PracticeCommentFeedItem): void => { result.get(practiceId)?.push(item); };
  for (const c of comments) {
    if (c.parent_id === null) {
      const practiceId = practiceOfTopLevel(c);
      if (practiceId === undefined || !topLevelVisible(c, practiceId)) continue;
      push(practiceId, toCommentFeedItem(c, practiceId, linkedMessage.get(c.id)?.id ?? null, targetAvailable(c, practiceId)));
      continue;
    }
    // 回覆：parent 必須是同目標的可見頂層留言（比照 countVisiblePracticeComments）
    const parent = byId.get(c.parent_id);
    if (!parent || parent.parent_id !== null || parent.target_type !== c.target_type || parent.target_id !== c.target_id) continue;
    const practiceId = practiceOfTopLevel(parent);
    if (practiceId === undefined || !topLevelVisible(parent, practiceId)) continue;
    if (!canViewCommentSubject(c, trustedViewer, targetOwner(c, practiceId), mentorParticipantIds)) continue;
    push(practiceId, toCommentFeedItem(c, practiceId, linkedMessage.get(c.id)?.id ?? null, targetAvailable(c, practiceId)));
  }
  for (const m of messages) {
    if (m.practice_id === null || (m.comment_id !== null && linkedMessage.has(m.comment_id))) continue;
    const checkinId = m.checkin_id ?? m.original_checkin_id;
    const available = checkinId == null || checkinPractice.get(checkinId) === m.practice_id;
    push(m.practice_id, toMessageFeedItem(m, m.practice_id, available));
  }
  for (const items of result.values()) items.sort(compareFeedItems);
  return result;
};

/**
 * 單一實踐的可見整合留言（抽屜用）；與焦點角標共用同一套規則
 * @param practiceId - 實踐 id
 * @param viewer - 已驗證的帶領人
 * @param db - prisma client 或 transaction client
 * @returns 依時間新到舊的項目
 */
export const listVisiblePracticeComments = async (practiceId: number, viewer: CoachViewer, db: FeedDb = prisma): Promise<PracticeCommentFeedItem[]> =>
  (await listVisiblePracticeCommentsBatch([practiceId], viewer, db)).get(practiceId) ?? [];
