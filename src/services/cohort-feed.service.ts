import { createHash } from 'node:crypto';
import { Prisma } from '../../generated/prisma';
import { getCohortContentState } from '../middleware/cohort-content-lifecycle.middleware';
import { BadRequestError, ConflictError, ForbiddenError, GoneError } from '../middleware/error.middleware';
import { prisma } from './database/prisma.service';

interface CountRow { count: bigint }

interface CommentPreviewUser {
  id: string;
  name: string;
  photoUrl: string | null;
  customId: string | null;
}

interface CommentPreview {
  id: string;
  content: string;
  createdAt: string;
  user?: CommentPreviewUser;
}

interface CohortFeedItem {
  id: string;
  checkinDate: string;
  mood: string | null;
  note: string;
  tags: string[];
  imageUrls: string[];
  createdAt: string;
  practice: { id: string; title: string };
  user?: {
    id: string;
    name: string;
    photoUrl: string | null;
    customId: string | null;
  };
  commentCount: number;
  commentPreview: CommentPreview[];
}

interface CohortFeed {
  perspective: 'coach' | 'learner';
  total: number;
  pendingResponseCount: number;
  items: CohortFeedItem[];
  snapshot?: string;
}

interface FeedDateQuery { from: string; to: string; snapshot?: string }

interface McpCheckin {
  id: string;
  checkinDate: string;
  note: string;
  practice: { title: string };
  user?: { name: string };
  commentCount: number;
}

interface McpCheckinPage {
  total: number;
  items: McpCheckin[];
  revision: string;
}

interface McpCheckinFeed extends Omit<McpCheckinPage, 'revision'> {
  perspective: 'coach';
  snapshot: string;
}

const COMMENT_PREVIEW_LIMIT = 2;

/** Hash the scoped data behind every page, including the fields used to render comment previews. */
const fingerprint = async (db: Prisma.TransactionClient, cohortId: number, from: string, to: string): Promise<string> => {
  const [result] = await db.$queryRaw<{ revision: string }[]>(Prisma.sql`
    SELECT encode(sha256(convert_to(COALESCE(string_agg(
      encode(sha256(convert_to(jsonb_build_array(
        pc.id, pc.checkin_date, pc.created_at, pc.note, pc.mood, pc.image_urls,
        p.id, p.external_id, p.title, u.id, u.external_id, u.nickname, u.custom_id, co.photo_url,
        (SELECT string_agg(
          encode(sha256(convert_to(jsonb_build_array(
            c.id, c.created_at, c.content, c.parent_id,
            cu.external_id, cu.nickname, cu.custom_id, cc.photo_url
          )::text, 'UTF8')), 'hex'), '' ORDER BY c.id
        )
        FROM comments c JOIN users cu ON cu.id = c.user_id
        LEFT JOIN contacts cc ON cc.id = cu.contact_id
        WHERE c.target_type = 'checkin' AND c.target_id = pc.id)
      )::text, 'UTF8')), 'hex'), '' ORDER BY pc.id
    ), ''), 'UTF8')), 'hex') AS revision
    FROM practice_checkins pc JOIN practices p ON p.id = pc.practice_id
    JOIN users u ON u.id = pc.user_id LEFT JOIN contacts co ON co.id = u.contact_id
    WHERE p.cohort_id = ${cohortId} AND p.deleted_at IS NULL AND pc.created_at IS NOT NULL
      AND pc.checkin_date BETWEEN ${from}::date AND ${to}::date
  `);
  return result.revision;
};

/** Resolve membership before accessing the cohort feed. */
const readFeed = async (
  db: Prisma.TransactionClient,
  cohortId: number,
  actorId: number,
  limit: number,
  offset: number,
  programId?: number,
  dates?: FeedDateQuery
): Promise<CohortFeed> => {
  const access = await db.cohorts.findFirst({
    where: { id: cohortId, ...(programId === undefined ? {} : { program_id: programId }), OR: [
      { program: { organization: { organization_members: { some: { user_id: actorId } } } } },
      { cohort_enrollments: { some: { user_id: actorId, status: 'joined' } } }
    ] },
    select: { program: { select: { organization: { select: { status: true, organization_members: { where: { user_id: actorId }, select: { id: true } } } } } } }
  });
  if (!access) throw new ForbiddenError('無權限查看本期動態');
  const perspective = access.program.organization.organization_members.length > 0 ? 'coach' as const : 'learner' as const;
  if (perspective === 'coach' && access.program.organization.status !== 'active') throw new ForbiddenError('此組織目前已停權');
  if (dates && (perspective !== 'coach' || programId === undefined)) throw new ForbiddenError('無權限查看指定日期的本期動態');
  if (dates && offset > 0 && !dates.snapshot) throw new BadRequestError('後續日期分頁缺少快照');
  let snapshot: string | undefined;
  if (dates) {
    const revision = await fingerprint(db, cohortId, dates.from, dates.to);
    snapshot = createHash('sha256').update(JSON.stringify([actorId, programId, cohortId, dates.from, dates.to, revision])).digest('hex');
    if (dates.snapshot !== undefined && dates.snapshot !== snapshot) {
      throw new ConflictError('本期打卡資料已變動，請重新查詢第一頁');
    }
  }
  const where: Prisma.practice_checkinsWhereInput = {
    practices: { cohort_id: cohortId, deleted_at: null },
    created_at: { not: null },
    ...(dates ? { checkin_date: { gte: new Date(dates.from), lte: new Date(dates.to) } } : {}),
  };
  const [rows, total, pendingRows] = await Promise.all([
    db.practice_checkins.findMany({
      where, orderBy: [{ created_at: 'desc' }, { id: 'desc' }], take: limit, skip: offset,
      select: {
        id: true,
        practice_id: true,
        user_id: true,
        checkin_date: true,
        mood: true,
        note: true,
        image_urls: true,
        created_at: true,
        practices: { select: { external_id: true, title: true } },
        users: {
          select: {
            external_id: true,
            nickname: true,
            custom_id: true,
            contacts: { select: { photo_url: true } },
          },
        },
      },
    }),
    db.practice_checkins.count({ where }),
    db.$queryRaw<CountRow[]>(Prisma.sql`
      SELECT COUNT(*)::bigint AS count
      FROM practice_checkins pc
      JOIN practices p ON p.id = pc.practice_id
      WHERE p.cohort_id = ${cohortId}
        AND p.deleted_at IS NULL
        AND pc.created_at IS NOT NULL
        ${dates ? Prisma.sql`AND pc.checkin_date BETWEEN ${dates.from}::date AND ${dates.to}::date` : Prisma.empty}
        AND NOT EXISTS (
          SELECT 1 FROM comments c
          WHERE c.target_type = 'checkin' AND c.target_id = pc.id
        )
    `)
  ]);

  const checkinIds = rows.map(r => r.id);

  const [commentCounts, commentPreviews] = checkinIds.length > 0
    ? await Promise.all([
        db.comments.groupBy({
          by: ['target_id'],
          where: { target_type: 'checkin', target_id: { in: checkinIds } },
          _count: true,
        }),
        db.comments.findMany({
          where: { target_type: 'checkin', target_id: { in: checkinIds }, parent_id: null },
          orderBy: dates ? [{ created_at: 'desc' }, { id: 'desc' }] : { created_at: 'desc' },
          select: {
            id: true,
            target_id: true,
            content: true,
            created_at: true,
            users: {
              select: {
                external_id: true,
                nickname: true,
                custom_id: true,
                contacts: { select: { photo_url: true } },
              },
            },
          },
        }),
      ])
    : [[], []];

  const countMap = new Map(commentCounts.map(c => [c.target_id, c._count]));

  const previewMap = new Map<number, CommentPreview[]>();
  for (const c of commentPreviews) {
    const existing = previewMap.get(c.target_id) ?? [];
    if (existing.length >= COMMENT_PREVIEW_LIMIT) continue;
    existing.push({
      id: String(c.id),
      content: c.content,
      createdAt: c.created_at?.toISOString() ?? new Date().toISOString(),
      user: c.users ? {
        id: c.users.external_id ?? String(c.target_id),
        name: c.users.nickname ?? '',
        photoUrl: c.users.contacts?.photo_url ?? null,
        customId: c.users.custom_id ?? null,
      } : undefined,
    });
    previewMap.set(c.target_id, existing);
  }

  const items: CohortFeedItem[] = rows.flatMap(row => {
    if (row.created_at === null) return [];
    return [{
      id: String(row.id),
      checkinDate: row.checkin_date.toISOString().split('T')[0],
      mood: row.mood,
      note: row.note ?? '',
      tags: [],
      imageUrls: row.image_urls,
      createdAt: row.created_at.toISOString(),
      practice: {
        id: row.practices.external_id ?? String(row.practice_id),
        title: row.practices.title,
      },
      user: row.users ? {
        id: row.users.external_id ?? String(row.user_id),
        name: row.users.nickname ?? '',
        photoUrl: row.users.contacts?.photo_url ?? null,
        customId: row.users.custom_id ?? null,
      } : undefined,
      commentCount: countMap.get(row.id) ?? 0,
      commentPreview: previewMap.get(row.id) ?? [],
    }];
  });

  return { perspective, total, pendingResponseCount: Number(pendingRows[0]?.count ?? 0n), items, ...(snapshot ? { snapshot } : {}) };
};

/** Keep the revision, access check, and returned rows in one database snapshot for date-filtered reads. */
const get = async (
  cohortId: number,
  actorId: number,
  limit: number,
  offset: number,
  programId?: number,
  dates?: FeedDateQuery
): Promise<CohortFeed> => dates === undefined
  ? readFeed(prisma, cohortId, actorId, limit, offset, programId)
  : prisma.$transaction(
    tx => readFeed(tx, cohortId, actorId, limit, offset, programId, dates),
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }
  );

/** Read only the delegated response fields and bind the revision to exactly those fields and page order. */
const getMcpSnapshot = async (
  organizationId: number,
  cohortId: number,
  actorId: number,
  limit: number,
  offset: number,
  programId: number,
  dates: FeedDateQuery,
  now = new Date()
): Promise<McpCheckinFeed> => prisma.$transaction(async db => {
  const cohort = await db.cohorts.findFirst({
    where: {
      id: cohortId,
      program_id: programId,
      deleted_at: null,
      program: {
        organization_id: organizationId,
        deleted_at: null,
        kind: 'lighthouse',
        organization: {
          status: 'active',
          organization_members: { some: {
            user_id: actorId,
            user: { OR: [{ is_active: true }, { is_active: null }] }
          } }
        },
      },
    },
    select: { end_date: true }
  });
  if (!cohort) throw new ForbiddenError('無權限查看指定日期的本期動態');
  if (getCohortContentState(cohort.end_date, now) === 'gone') throw new GoneError('本期內容已超過結束後 90 天保留期限');
  if (offset > 0 && !dates.snapshot) throw new BadRequestError('後續日期分頁缺少快照');

  const [page] = await db.$queryRaw<McpCheckinPage[]>(Prisma.sql`
    WITH scoped_checkins AS (
      SELECT pc.id, pc.created_at, jsonb_strip_nulls(jsonb_build_object(
        'id', pc.id::text,
        'checkinDate', to_char(pc.checkin_date, 'YYYY-MM-DD'),
        'note', COALESCE(pc.note, ''),
        'practice', jsonb_build_object('title', p.title),
        'user', CASE WHEN u.id IS NOT NULL THEN jsonb_build_object('name', COALESCE(u.nickname, '')) END,
        'commentCount', (SELECT COUNT(*) FROM comments c WHERE c.target_type = 'checkin' AND c.target_id = pc.id)
      )) AS item
      FROM practice_checkins pc JOIN practices p ON p.id = pc.practice_id
      LEFT JOIN users u ON u.id = pc.user_id
      WHERE p.cohort_id = ${cohortId} AND p.deleted_at IS NULL AND pc.created_at IS NOT NULL
        AND pc.checkin_date BETWEEN ${dates.from}::date AND ${dates.to}::date
    )
    SELECT COUNT(*)::int AS total,
      encode(sha256(convert_to(COALESCE(string_agg(
        encode(sha256(convert_to(jsonb_build_array(created_at, item)::text, 'UTF8')), 'hex'),
        '' ORDER BY created_at DESC, id DESC
      ), ''), 'UTF8')), 'hex') AS revision,
      (
        SELECT COALESCE(jsonb_agg(item ORDER BY created_at DESC, id DESC), '[]'::jsonb)
        FROM (SELECT id, created_at, item FROM scoped_checkins ORDER BY created_at DESC, id DESC
              LIMIT ${limit} OFFSET ${offset}) AS page
      ) AS items
    FROM scoped_checkins
  `);
  const snapshot = createHash('sha256')
    .update(JSON.stringify([organizationId, actorId, programId, cohortId, dates.from, dates.to, page.revision]))
    .digest('hex');
  if (dates.snapshot !== undefined && dates.snapshot !== snapshot) throw new ConflictError('本期打卡資料已變動，請重新查詢第一頁');

  return { perspective: 'coach', total: page.total, items: page.items, snapshot };
}, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });

export const cohortFeedService = { get, getMcpSnapshot };
