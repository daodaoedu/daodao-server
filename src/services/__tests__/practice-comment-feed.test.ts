import { prismaMock } from '../../../tests/utils/prisma-mock';

jest.mock('../database/prisma.service', () => ({ prisma: prismaMock }));

import { listVisiblePracticeComments, listVisiblePracticeCommentsBatch } from '../practice-comment-feed.service';

/**
 * 場景（daodao#576 FR-013）：學員 B(77) 有實踐 31（打卡 9）與實踐 32（打卡 10）；呼叫者為帶領人 42。
 */
const COACH = { id: 42 };
const at = (iso: string | null): Date | null => (iso ? new Date(iso) : null);
const comment = (id: number, userId: number, targetType: string, targetId: number, opts: { visibility?: string; parent?: number | null; at?: string | null; role?: string | null } = {}) => ({
  id, user_id: userId, target_type: targetType, target_id: targetId, visibility: opts.visibility ?? 'public', parent_id: opts.parent ?? null,
  content: `comment ${id}`, created_at: at(opts.at === undefined ? `2026-07-${10 + (id % 10)}T00:00:00Z` : opts.at), author_role: opts.role ?? null, users: { nickname: `u${userId}` }
});
const message = (id: number, practiceId: number, recipient: number, commentId: number | null, checkinId: number | null = null) => ({
  id, practice_id: practiceId, recipient_user_id: recipient, sender_user_id: 43, checkin_id: checkinId, comment_id: commentId,
  body: `message ${id}`, sent_at: new Date('2026-07-01T00:00:00Z'), sender: { nickname: 'coach2' }
});

beforeEach(() => {
  prismaMock.practices.findMany.mockResolvedValue([{ id: 31, user_id: 77 }, { id: 32, user_id: 77 }] as never);
  prismaMock.practice_checkins.findMany.mockResolvedValue([{ id: 9, practice_id: 31 }, { id: 10, practice_id: 32 }] as never);
  prismaMock.comments.findMany.mockResolvedValue([
    comment(100, 50, 'checkin', 9),                                        // A 在 B 的打卡留言 → 31 +1
    comment(101, 77, 'checkin', 9, { parent: 100 }),                       // B 回覆 → 31 +1
    comment(102, 50, 'practice', 32),                                      // 別的實踐 → 不算進 31
    comment(103, 60, 'practice', 31, { visibility: 'private' }),           // 他人私密、非燈塔來源 → 帶領人看不到
    comment(104, 43, 'checkin', 9, { visibility: 'private', role: 'coach' }), // 另一位帶領人從燈塔送出（m7 連結）
    comment(105, 43, 'checkin', 999, { visibility: 'private', at: null, role: 'coach' }), // 目標打卡已刪除（m8 連結）
    comment(106, 60, 'checkin', 9, { visibility: 'private', parent: 104 })  // 他人私密回覆 → 看不到
  ] as never);
  prismaMock.cohort_messages.findMany.mockResolvedValue([
    message(7, 31, 77, 104, 9),
    message(8, 31, 77, 105),
    message(9, 31, 77, null),   // 舊資料：沒有對應留言
    message(10, 31, 99, null)   // 收件人不是實踐擁有者 → 不算
  ] as never);
});

describe('listVisiblePracticeComments', () => {
  it.each([
    [4, 50, ['c:201', 'c:202']],
    [4, 60, ['c:203', 'c:204']],
    [1, 50, []]
  ])('preserves assigned mentor permissions from stored role %i and participant %i, with visible-parent rules', async (roleId, participantId, expected) => {
    prismaMock.users.findUnique.mockResolvedValue({ role_id: roleId } as never);
    prismaMock.mentor_participants.findMany.mockResolvedValue([{ participant_id: participantId }] as never);
    prismaMock.cohort_messages.findMany.mockResolvedValue([]);
    prismaMock.comments.findMany.mockResolvedValue([
      comment(201, 50, 'practice', 31, { visibility: 'private' }),
      comment(202, 50, 'practice', 31, { visibility: 'private', parent: 201 }),
      comment(203, 60, 'practice', 31, { visibility: 'private' }),
      comment(204, 50, 'practice', 31, { visibility: 'public', parent: 203 }),
      comment(205, 60, 'practice', 31, { visibility: 'private', parent: 201 })
    ] as never);
    // Extra caller-supplied role cannot grant mentor access: the stored role is authoritative.
    const untrustedRole = { id: 42, role: '4' };
    const items = await listVisiblePracticeComments(31, untrustedRole, prismaMock);
    expect(items.map(item => item.id).sort()).toEqual(expected);
  });

  it('counts each real comment once across sources, includes replies and legacy messages, and excludes other practices and invisible comments', async () => {
    const items = await listVisiblePracticeComments(31, COACH, prismaMock);
    expect(items.map(i => i.id).sort()).toEqual(['c:100', 'c:101', 'c:104', 'c:105', 'm:9']);
  });

  it('marks lighthouse-linked comments with source=lighthouse and keeps target/role facts independent', async () => {
    const items = await listVisiblePracticeComments(31, COACH, prismaMock);
    const byId = new Map(items.map(i => [i.id, i]));
    expect(byId.get('c:104')).toEqual(expect.objectContaining({ source: 'lighthouse', commentId: 104, messageId: 7, checkinId: 9, authorRole: 'coach', targetAvailable: true }));
    expect(byId.get('c:100')).toEqual(expect.objectContaining({ source: 'checkin', checkinId: 9, authorRole: 'unknown', messageId: null }));
    expect(byId.get('c:101')).toEqual(expect.objectContaining({ source: 'checkin', parentId: 100 }));
    expect(byId.get('m:9')).toEqual(expect.objectContaining({ source: 'lighthouse', commentId: null, messageId: 9, authorRole: 'coach', body: 'message 9', checkinId: null }));
  });

  it('keeps a check-in comment whose check-in was deleted as a check-in comment with targetAvailable=false', async () => {
    const items = await listVisiblePracticeComments(31, COACH, prismaMock);
    expect(items.find(i => i.id === 'c:105')).toEqual(expect.objectContaining({ checkinId: 999, targetAvailable: false, sentAt: null }));
  });

  it('orders newest first with missing dates last', async () => {
    const items = await listVisiblePracticeComments(31, COACH, prismaMock);
    const dates = items.map(i => i.sentAt?.getTime() ?? null);
    expect(dates[dates.length - 1]).toBeNull();
    const dated = dates.filter((d): d is number => d !== null);
    expect(dated).toEqual([...dated].sort((a, b) => b - a));
  });

  it('batch keeps each practice separate (a comment on practice 32 only counts for 32)', async () => {
    const map = await listVisiblePracticeCommentsBatch([31, 32], COACH, prismaMock);
    expect(map.get(31)).toHaveLength(5);
    expect(map.get(32)?.map(i => i.id)).toEqual(['c:102']);
  });
});
