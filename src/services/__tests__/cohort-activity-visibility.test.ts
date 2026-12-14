import { prismaMock } from '@tests/utils/prisma-mock';
jest.mock('../database/prisma.service', () => ({ prisma: prismaMock }));
import { cohortActivityService } from '../cohort-activity.service';

const now = new Date('2026-12-13T12:00:00Z');
const query = { hasText: false, limit: 50, offset: 0 };
const comments = [
  { id: 1, user_id: 51, visibility: 'private', parent_id: null, content: 'hidden parent' },
  { id: 2, user_id: 42, visibility: 'public', parent_id: 1, content: 'hidden child' },
  { id: 3, user_id: 51, visibility: 'public', parent_id: null, content: 'public' },
  { id: 4, user_id: 51, visibility: 'private', parent_id: 3, content: 'hidden reply' },
  { id: 5, user_id: 42, visibility: 'private', parent_id: 3, content: 'my reply' },
  { id: 6, user_id: 52, visibility: 'private', parent_id: null, content: 'linked coach' }
].map(c => ({ ...c, target_type: 'checkin', target_id: 10, created_at: now }));
const base = { occurred_at: now, practice_id: 7, practice_title: 'Reading', has_text: true };
const checkin = { ...base, type: 'checkin', id: '10', user_id: 5, summary: 'Day 1', meta: { commentCount: 6 } };
const events = comments.map(c => ({
  ...base, type: 'comment', id: String(c.id), user_id: c.user_id, summary: c.content, detail: c.content,
  meta: { isReply: c.parent_id !== null, targetCheckinId: 10, visibility: c.visibility }
}));

describe('cohort activity follows visible check-in history (#639 FR-07)', () => {
  beforeEach(() => {
    prismaMock.cohorts.findFirst.mockResolvedValue({
      id: 2, program: { organization: { timezone: 'Asia/Taipei', status: 'active', organization_members: [{ id: 1 }] } }
    } as never);
    prismaMock.practices.findMany.mockResolvedValue([{ id: 7, user_id: 5, title: 'Reading', template_id: null, start_date: null, end_date: null }] as never);
    prismaMock.practice_checkins.findMany.mockResolvedValue([{ id: 10, practice_id: 7, user_id: 5 }] as never);
    prismaMock.cohort_messages.findMany.mockResolvedValue([{ id: 9, practice_id: 7, recipient_user_id: 5, comment_id: 6, checkin_id: 10 }] as never);
    prismaMock.comments.findMany.mockResolvedValue(comments as never);
    prismaMock.$queryRaw.mockResolvedValue([checkin, ...events] as never);
  });

  it('filters before pagination and stats, counting only visible comments on the check-in', async () => {
    const page = await cohortActivityService.list(1, 2, 42, { ...query, limit: 3 }, now);
    expect(page.items.map(item => item.id)).toEqual(['10', '3', '5']);
    expect(page.items[0].meta.commentCount).toBe(3);
    expect(page.stats).toEqual({ checkins: 1, comments: 3, rhythm: 0, total: 4 });
    expect(page.total).toBe(4);
    const last = await cohortActivityService.list(1, 2, 42, { ...query, offset: 3 }, now);
    expect(last.items.map(item => item.id)).toEqual(['6']);
  });

  it('does not reveal matches for hidden text or a public reply under a hidden root', async () => {
    const result = await cohortActivityService.list(1, 2, 42, { ...query, q: 'hidden' }, now);
    expect(result.items).toEqual([]);
    expect(result.stats.total).toBe(0);
  });

  it.each([1, 2, 4])('hides comment %i on direct detail access', async id => {
    prismaMock.$queryRaw.mockResolvedValueOnce([events[id - 1]] as never);
    await expect(cohortActivityService.get(1, 2, 42, 'comment', String(id), now)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('keeps the same count on check-in detail and opens a visible reply', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([checkin] as never).mockResolvedValueOnce([events[4]] as never);
    await expect(cohortActivityService.get(1, 2, 42, 'checkin', '10', now)).resolves.toMatchObject({ meta: { commentCount: 3 } });
    await expect(cohortActivityService.get(1, 2, 42, 'comment', '5', now)).resolves.toMatchObject({ detail: 'my reply' });
  });
});
