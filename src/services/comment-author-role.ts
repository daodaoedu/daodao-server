import type { Prisma } from '../../generated/prisma';

/** 留言當時作者身分（comments.author_role）；NULL 代表不適用或舊資料未記錄 */
export const COMMENT_AUTHOR_ROLES = { COACH: 'coach', PARTICIPANT: 'participant' } as const;
export type CommentAuthorRole = typeof COMMENT_AUTHOR_ROLES[keyof typeof COMMENT_AUTHOR_ROLES];
/** 讀出時的身分：NULL（舊資料）→ unknown，不以現今成員資格推定 */
export type CommentAuthorRoleView = CommentAuthorRole | 'unknown';

type AuthorRoleDb = Pick<Prisma.TransactionClient, 'practices' | 'practice_checkins' | 'organization_members'>;

/**
 * 判定留言「寫入當下」的作者身分（daodao#576 FR-008）。
 * 只處理實踐與打卡留言：實踐屬於燈塔場次（program.kind = lighthouse）、該組織 active，
 * 且留言者是該組織成員 → coach；其餘 → participant。其他 target 回 null（不記錄）。
 * @param db - prisma client 或 transaction client
 * @param params - targetType、內部 target id 與留言者 id
 * @returns 'coach' | 'participant' | null
 */
export const resolveCommentAuthorRole = async (
  db: AuthorRoleDb,
  params: { targetType: string; targetInternalId: number; userId: number }
): Promise<CommentAuthorRole | null> => {
  const { targetType, targetInternalId, userId } = params;
  if (targetType !== 'practice' && targetType !== 'checkin') return null;
  let practiceId: number | null = targetInternalId;
  if (targetType === 'checkin') {
    const checkin = await db.practice_checkins.findUnique({ where: { id: targetInternalId }, select: { practice_id: true } });
    practiceId = checkin?.practice_id ?? null;
  }
  if (practiceId === null) return COMMENT_AUTHOR_ROLES.PARTICIPANT;
  const practice = await db.practices.findUnique({
    where: { id: practiceId },
    select: { cohorts: { select: { program: { select: { kind: true, organization_id: true, organization: { select: { status: true } } } } } } }
  });
  const program = practice?.cohorts?.program;
  if (!program || program.kind !== 'lighthouse' || program.organization?.status !== 'active') return COMMENT_AUTHOR_ROLES.PARTICIPANT;
  const member = await db.organization_members.findFirst({ where: { organization_id: program.organization_id, user_id: userId }, select: { id: true } });
  return member ? COMMENT_AUTHOR_ROLES.COACH : COMMENT_AUTHOR_ROLES.PARTICIPANT;
};

/**
 * 把 DB 的 author_role 轉成對外值；未知值與 NULL 都回 unknown
 * @param value - comments.author_role
 * @returns 對外身分
 */
export const toAuthorRoleView = (value: string | null | undefined): CommentAuthorRoleView =>
  value === COMMENT_AUTHOR_ROLES.COACH || value === COMMENT_AUTHOR_ROLES.PARTICIPANT ? value : 'unknown';
