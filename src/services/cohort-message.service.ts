import { Prisma, type practice_checkins } from '../../generated/prisma';
import { LIGHTHOUSE_AUDIT_ACTIONS } from '../constants/audit-action';
import { NOTIFICATION_TYPES } from '../constants/notification-type';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../middleware/error.middleware';
import type { CohortParticipantCheckinsQuery, SendCohortMessageInput } from '../validators/cohort-message.validators';
import { isCohortArchived } from './cohort-focus.service';
import { COMMENT_AUTHOR_ROLES } from './comment-author-role';
import { prisma } from './database/prisma.service';
import { notificationEventService } from './notification-event.service';
import { listVisiblePracticeComments, toCommentFeedItem, toMessageFeedItem, type PracticeCommentFeedItem } from './practice-comment-feed.service';

/**
 * 今日焦點的抽屜互動（daodao#576）：
 * - 打卡紀錄：帶領人看「某參與者 × 某實踐」的打卡，keyset 分頁
 * - 整合留言紀錄：某參與者 × 某實踐全部可見留言（與焦點角標同一口徑）
 * - 送出留言：指定實踐或其中一筆打卡，以 submissionId 冪等
 */

const personSelect = { id: true, nickname: true, contacts: { select: { photo_url: true } } } as const;
const mapPerson = (user: { id: number; nickname: string | null; contacts: { photo_url: string | null } | null }) => ({ userId: user.id, nickname: user.nickname, avatar: user.contacts?.photo_url ?? null });

/**
 * 呼叫者必須是場次所屬組織的成員且組織 active
 * @param programId - 方案 id
 * @param cohortId - 場次 id
 * @param actorId - 呼叫者
 * @returns 場次資訊
 */
const assertCoach = async (programId: number, cohortId: number, actorId: number) => {
  const cohort = await prisma.cohorts.findFirst({
    where: { id: cohortId, program_id: programId, program: { organization: { status: 'active', organization_members: { some: { user_id: actorId } } } } },
    select: { id: true, display_name: true, status: true, archived_at: true }
  });
  if (!cohort) throw new ForbiddenError('無權限操作此場次');
  return cohort;
};
/**
 * 參與者必須是本場次已加入的成員（曾退出／被移除的看不到內容層）
 * @param cohortId - 場次 id
 * @param userId - 參與者
 * @returns 參與者摘要
 */
const assertParticipant = async (cohortId: number, userId: number) => {
  const enrollment = await prisma.cohort_enrollments.findFirst({
    where: { cohort_id: cohortId, user_id: userId, status: 'joined' },
    select: { user: { select: personSelect } }
  });
  if (!enrollment?.user) throw new NotFoundError('找不到此參與者');
  return mapPerson(enrollment.user);
};
/**
 * 實踐必須屬於該參與者、在本場次且未刪除
 * @param cohortId - 場次 id
 * @param userId - 參與者
 * @param practiceId - 實踐 id
 * @returns 實踐
 */
const assertPractice = async (cohortId: number, userId: number, practiceId: number) => {
  const practice = await prisma.practices.findFirst({
    where: { id: practiceId, cohort_id: cohortId, user_id: userId, deleted_at: null },
    select: { id: true, external_id: true, title: true, start_date: true, end_date: true, practice_templates: { select: { title: true } } }
  });
  if (!practice) throw new NotFoundError('找不到此參與者的實踐');
  return practice;
};

type CheckinCursor = { createdAt: string | null; id: number };
const encodeCursor = (cursor: CheckinCursor): string => Buffer.from(JSON.stringify(cursor)).toString('base64url');
/**
 * 解開打卡分頁游標
 * @param raw - 游標字串
 * @returns 游標內容
 */
const decodeCursor = (raw: string): CheckinCursor => {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (typeof parsed === 'object' && parsed !== null) {
      const { createdAt, id } = parsed as { createdAt?: unknown; id?: unknown };
      const validDate = createdAt === null || (typeof createdAt === 'string' && !Number.isNaN(Date.parse(createdAt)));
      if (validDate && typeof id === 'number' && Number.isInteger(id) && id >= 1 && id <= 2147483647) return { createdAt: createdAt as string | null, id };
    }
  } catch {
    // fall through
  }
  throw new BadRequestError('無效的分頁游標');
};

/**
 * 打卡紀錄（FR-006）：依 created_at 新到舊、id 新到舊；created_at 缺值排最後
 * @param programId - 方案 id
 * @param cohortId - 場次 id
 * @param actorId - 帶領人
 * @param userId - 參與者
 * @param practiceId - 實踐 id
 * @param query - 分頁參數
 * @returns 打卡紀錄頁
 */
const listCheckins = async (programId: number, cohortId: number, actorId: number, userId: number, practiceId: number, query: Partial<CohortParticipantCheckinsQuery> = {}) => {
  await assertCoach(programId, cohortId, actorId);
  const participant = await assertParticipant(cohortId, userId);
  const practice = await assertPractice(cohortId, userId, practiceId);
  const limit = query.limit ?? 20;
  const cursor = query.cursor ? decodeCursor(query.cursor) : null;
  if (cursor && !await prisma.practice_checkins.findFirst({ where: { id: cursor.id, practice_id: practiceId }, select: { id: true } })) {
    throw new BadRequestError('分頁游標已失效，請重新載入紀錄');
  }
  // Read the boundary timestamp inside PostgreSQL: JS Date loses the stored microseconds.
  // Scope both rows to this practice, and ignore the client timestamp (including null).
  const after = cursor === null ? Prisma.empty : Prisma.sql`AND EXISTS (
    SELECT 1 FROM practice_checkins boundary
    WHERE boundary.id = ${cursor.id} AND boundary.practice_id = ${practiceId}
      AND (
        (boundary.created_at IS NULL AND pc.created_at IS NULL AND pc.id < boundary.id)
        OR (boundary.created_at IS NOT NULL AND (
          pc.created_at < boundary.created_at
          OR (pc.created_at = boundary.created_at AND pc.id < boundary.id)
          OR pc.created_at IS NULL
        ))
      )
  )`;
  const [total, rows] = await Promise.all([
    prisma.practice_checkins.count({ where: { practice_id: practiceId } }),
    prisma.$queryRaw<Array<Pick<practice_checkins, 'id' | 'checkin_date' | 'mood' | 'note' | 'image_urls' | 'created_at'>>>(Prisma.sql`
      SELECT pc.id, pc.checkin_date, pc.mood, pc.note, pc.image_urls, pc.created_at
      FROM practice_checkins pc
      WHERE pc.practice_id = ${practiceId} ${after}
      ORDER BY pc.created_at DESC NULLS LAST, pc.id DESC
      LIMIT ${limit + 1}
    `)
  ]);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    participant,
    practice: { id: practice.id, externalId: practice.external_id ?? null, title: practice.practice_templates?.title ?? practice.title, startDate: practice.start_date, endDate: practice.end_date },
    total,
    items: page.map(item => ({ id: item.id, checkinDate: item.checkin_date, createdAt: item.created_at, note: item.note, mood: item.mood, imageUrls: item.image_urls })),
    nextCursor: rows.length > limit && last ? encodeCursor({ createdAt: last.created_at ? last.created_at.toISOString() : null, id: last.id }) : null
  };
};

/**
 * 整合留言紀錄（FR-006、FR-013）：只含指定實踐
 * @param programId - 方案 id
 * @param cohortId - 場次 id
 * @param actorId - 帶領人
 * @param userId - 參與者
 * @param practiceId - 實踐 id
 * @returns 整合紀錄
 */
const listMessages = async (programId: number, cohortId: number, actorId: number, userId: number, practiceId: number) => {
  await assertCoach(programId, cohortId, actorId);
  const participant = await assertParticipant(cohortId, userId);
  await assertPractice(cohortId, userId, practiceId);
  const items = await listVisiblePracticeComments(practiceId, { id: actorId });
  return { participant, practiceId, total: items.length, items };
};

const isUniqueViolation = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002';

type SendOutcome = { created: boolean; item: PracticeCommentFeedItem };

/** Revalidate after the submission lock and hold the authorization through commit.
 * Match removal/exit order: cohort, then practice, then enrollment. */
const lockMessageTarget = async (
  tx: Prisma.TransactionClient, programId: number, cohortId: number, actorId: number,
  userId: number, practiceId: number, checkinId: number | null
): Promise<void> => {
  const [cohort] = await tx.$queryRaw<Array<{ status: string; archived_at: Date | null }>>`
    SELECT c.status, c.archived_at
    FROM organization o
    JOIN organization_members m ON m.organization_id = o.id AND m.user_id = ${actorId}
    JOIN programs p ON p.organization_id = o.id
    JOIN cohorts c ON c.program_id = p.id
    WHERE o.status = 'active' AND p.id = ${programId} AND p.deleted_at IS NULL AND p.archived_at IS NULL
      AND c.id = ${cohortId} AND c.deleted_at IS NULL
    FOR SHARE OF o, m, p, c`;
  if (!cohort) throw new ForbiddenError('無權限操作此場次');
  if (isCohortArchived(cohort)) throw new ConflictError('本期已封存，內容目前為唯讀');

  const [target] = await tx.$queryRaw<Array<{ id: number }>>`
    SELECT p.id FROM practices p
    JOIN cohort_enrollments e ON e.cohort_id = p.cohort_id AND e.user_id = p.user_id
    WHERE p.id = ${practiceId} AND p.cohort_id = ${cohortId} AND p.user_id = ${userId}
      AND p.deleted_at IS NULL AND e.status = 'joined'
    FOR SHARE OF p, e`;
  if (!target) throw new NotFoundError('找不到此參與者的實踐');

  if (checkinId !== null) {
    const [checkin] = await tx.$queryRaw<Array<{ id: number }>>`
      SELECT id FROM practice_checkins
      WHERE id = ${checkinId} AND practice_id = ${practiceId} AND user_id = ${userId}
      FOR SHARE`;
    if (!checkin) throw new NotFoundError('找不到此實踐的打卡');
  }
};

/**
 * 送出留言（FR-010～012、014、020、023）：新留言為私密，回覆沿用所選留言可見性，建立 comment（target＝打卡或實踐）與 cohort_messages，
 * 以 (sender, submissionId) 冪等；只有新建才發通知
 * @param programId - 方案 id
 * @param cohortId - 場次 id
 * @param actorId - 帶領人
 * @param userId - 參與者
 * @param input - 留言內容
 * @returns created=true 為新建（201），false 為重放（200）
 */
const sendMessage = async (programId: number, cohortId: number, actorId: number, userId: number, input: SendCohortMessageInput): Promise<SendOutcome> => {
  const cohort = await assertCoach(programId, cohortId, actorId);
  if (isCohortArchived(cohort)) throw new ConflictError('本期已封存，內容目前為唯讀');
  await assertParticipant(cohortId, userId);
  const practice = await assertPractice(cohortId, userId, input.practiceId);
  const checkinId = input.checkinId ?? null;
  if (checkinId !== null) {
    const checkin = await prisma.practice_checkins.findFirst({ where: { id: checkinId, practice_id: input.practiceId, user_id: userId }, select: { id: true } });
    // 不降級成實踐留言：指定的打卡不屬於此實踐就整筆拒絕
    if (!checkin) throw new NotFoundError('找不到此實踐的打卡');
  }
  const body = input.body.trim();
  // PostgreSQL UUID equality is case-insensitive; receipt text and lock keys must agree.
  const submissionId = input.submissionId.toLowerCase();

  const attempt = (): Promise<SendOutcome & { publicRootAuthor?: number }> => prisma.$transaction(async tx => {
    // Serialize one logical submission even if deletion removes its message/unique key.
    // Hash collisions only serialize unrelated submissions; actor and UUID still scope the receipt.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${actorId}::int, hashtext(${submissionId}))`;
    const existing = await tx.cohort_messages.findFirst({
      where: { sender_user_id: actorId, submission_id: submissionId },
      select: {
        id: true, cohort_id: true, recipient_user_id: true, practice_id: true, checkin_id: true, comment_id: true, sender_user_id: true, body: true, sent_at: true,
        sender: { select: { nickname: true } },
        comment: { select: { id: true, user_id: true, target_id: true, target_type: true, visibility: true, parent_id: true, content: true, created_at: true, author_role: true, users: { select: { nickname: true } } } }
      }
    });
    if (existing) {
      const same = existing.cohort_id === cohortId && existing.recipient_user_id === userId && existing.practice_id === input.practiceId
        && existing.checkin_id === checkinId && existing.body.trim() === body;
      if (!same) throw new ConflictError('此 submissionId 已用於不同內容的留言');
      // Two different replies may share the same root. Only the receipt identifies the selected node.
      if (existing.comment?.parent_id != null || input.replyToCommentId !== undefined) {
        const [receipt] = await tx.$queryRaw<Array<{ selected: string | null }>>`
          SELECT new_value->>'replyToCommentId' AS selected FROM audit_logs
          WHERE admin_id = ${actorId} AND action_type = ${LIGHTHOUSE_AUDIT_ACTIONS.COHORT_MESSAGE_SENT}
            AND new_value->>'submissionId' = ${submissionId}
          LIMIT 1
        ` ?? [];
        if (!receipt?.selected || receipt.selected !== String(input.replyToCommentId)) {
          throw new ConflictError('此 submissionId 已用於不同留言目標');
        }
      }
      const item = existing.comment
        ? toCommentFeedItem(existing.comment, input.practiceId, existing.id, true)
        : toMessageFeedItem(existing, input.practiceId, true);
      return { created: false, item };
    }
    // Audit rows survive comment/message CASCADE deletion. Never recreate a deleted submission.
    const receipts = await tx.$queryRaw<Array<{ id: bigint }>>`
      SELECT id FROM audit_logs
      WHERE admin_id = ${actorId} AND action_type = ${LIGHTHOUSE_AUDIT_ACTIONS.COHORT_MESSAGE_SENT}
        AND new_value->>'submissionId' = ${submissionId}
      LIMIT 1
    `;
    if (receipts?.length) throw new ConflictError('此留言已送出後刪除，請重新撰寫留言');
    let publicRootAuthor: number | undefined;
    await lockMessageTarget(tx, programId, cohortId, actorId, userId, input.practiceId, checkinId);
    let parentId: number | null = null;
    let visibility: 'public' | 'private' = 'private';
    if (input.replyToCommentId !== undefined) {
      // Hold the selected node and its root stable while rechecking the same audience as the drawer.
      await tx.$queryRaw`
        SELECT id FROM comments
        WHERE id = ${input.replyToCommentId}
           OR id = (SELECT parent_id FROM comments WHERE id = ${input.replyToCommentId})
        ORDER BY id FOR SHARE
      `;
      const items = await listVisiblePracticeComments(input.practiceId, { id: actorId }, tx);
      const selected = items.find(item => item.commentId === input.replyToCommentId);
      if (!selected?.targetAvailable || selected.checkinId !== checkinId || !selected.visibility) {
        throw new NotFoundError('找不到可回覆的留言');
      }
      parentId = selected.parentId ?? input.replyToCommentId;
      const root = items.find(item => item.commentId === parentId);
      if (!root?.targetAvailable || root.parentId !== null || root.checkinId !== checkinId || !root.visibility) {
        throw new NotFoundError('找不到可回覆的留言');
      }
      if ((input.replyToVisibility && input.replyToVisibility !== selected.visibility)
        || (root.visibility === 'private' && selected.visibility === 'public')) {
        throw new ConflictError('留言可見性已改變，請重新確認');
      }
      visibility = selected.visibility;
      // A private reply is only visible to its author and the target owner, not every root author.
      if (visibility === 'public') publicRootAuthor = root.senderUserId ?? undefined;
    } else if (input.replyToVisibility !== undefined) {
      throw new BadRequestError('請指定要回覆的留言');
    }
    const comment = await tx.comments.create({
      data: {
        target_type: checkinId !== null ? 'checkin' : 'practice', target_id: checkinId ?? input.practiceId,
        user_id: actorId, content: body, visibility, parent_id: parentId, author_role: COMMENT_AUTHOR_ROLES.COACH
      },
      select: { id: true, user_id: true, target_id: true, target_type: true, visibility: true, parent_id: true, content: true, created_at: true, author_role: true, users: { select: { nickname: true } } }
    });
    const message = await tx.cohort_messages.create({
      data: {
        cohort_id: cohortId, sender_user_id: actorId, recipient_user_id: userId, practice_id: input.practiceId,
        checkin_id: checkinId, comment_id: comment.id, submission_id: submissionId, category: null, template_id: null, body
      },
      select: { id: true }
    });
    await tx.$executeRaw`
      INSERT INTO audit_logs (admin_id, action_type, target_resource, target_id, new_value)
      VALUES (${actorId}, ${LIGHTHOUSE_AUDIT_ACTIONS.COHORT_MESSAGE_SENT}, 'cohort', ${String(cohortId)},
              ${JSON.stringify({ submissionId, replyToCommentId: input.replyToCommentId, messageId: message.id, commentId: comment.id, recipientUserId: userId, practiceId: input.practiceId, checkinId })}::jsonb)
    `;
    return { created: true, publicRootAuthor, item: toCommentFeedItem(comment, input.practiceId, message.id, true) };
  });

  let outcome: Awaited<ReturnType<typeof attempt>>;
  try {
    outcome = await attempt();
  } catch (error) {
    // 併發的同一 submissionId 撞 unique：交易已回滾，重讀走重放路徑
    if (!isUniqueViolation(error)) throw error;
    outcome = await attempt();
  }

  const { item, publicRootAuthor } = outcome;
  if (outcome.created && item.parentId !== null && item.commentId !== null) {
    const payload = {
      content: body,
      practice_title: practice.title,
      ...(practice.external_id && { entity_external_id: practice.external_id }),
      ...(checkinId !== null && { checkinId })
    };
    const event = { actorId, entityType: 'comment' as const, entityId: item.commentId, priority: 'P1' as const };
    await notificationEventService.createEvent({
      ...event, type: NOTIFICATION_TYPES.COMMENT, recipientId: userId, payload
    });
    if (publicRootAuthor && publicRootAuthor !== actorId && publicRootAuthor !== userId) {
      await notificationEventService.createEvent({
        ...event, type: NOTIFICATION_TYPES.COMMENT_REPLY, recipientId: publicRootAuthor,
        payload: { ...payload, parent_comment_id: item.parentId }
      });
    }
  } else if (outcome.created) {
    await notificationEventService.createEvent({
      type: NOTIFICATION_TYPES.COHORT_MESSAGE,
      actorId,
      recipientId: userId,
      entityType: 'cohort',
      entityId: cohortId,
      payload: {
        message: `帶領人在「${cohort.display_name}」給你留言`,
        messageId: outcome.item.messageId,
        commentId: outcome.item.commentId,
        preview: body.slice(0, 80),
        practice_title: practice.practice_templates?.title ?? practice.title,
        ...(practice.external_id && { entity_external_id: practice.external_id }),
        ...(checkinId !== null && { checkinId })
      },
      priority: 'P1'
    });
  }
  return { created: outcome.created, item };
};

export const cohortMessageService = { listCheckins, listMessages, sendMessage };
