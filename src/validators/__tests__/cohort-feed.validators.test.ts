import { cohortCoachFeedQuerySchema, cohortFeedQuerySchema, cohortSnapshotFeedQuerySchema, lighthouseMcpFeedQuerySchema, lighthouseMcpFeedResponseSchema } from '../cohort-feed.validators';

const dateRange = { from: '2026-11-01', to: '2026-11-02' };
const snapshot = 'a'.repeat(64);

describe('cohort feed query contract', () => {
  it('preserves the legacy coach and learner pagination parameters', () => {
    const input = { limit: '3', offset: '2' };
    expect(cohortCoachFeedQuerySchema.parse(input)).toEqual({ limit: 3, offset: 2 });
    expect(cohortFeedQuerySchema.parse(input)).toEqual({ limit: 3, offset: 2 });
  });

  it('allows the initial date range and requires its snapshot on later pages', () => {
    expect(cohortSnapshotFeedQuerySchema.parse(dateRange)).toEqual({ ...dateRange, offset: 0, limit: 30 });
    expect(cohortSnapshotFeedQuerySchema.parse({ ...dateRange, offset: '1', snapshot }))
      .toEqual({ ...dateRange, offset: 1, limit: 30, snapshot });
    expect(cohortSnapshotFeedQuerySchema.safeParse({ ...dateRange, offset: '1' }).success).toBe(false);
    expect(cohortSnapshotFeedQuerySchema.safeParse({}).success).toBe(false);
  });

  it('limits only delegated queries to 31 inclusive calendar days', () => {
    const boundary = { from: '2026-12-15', to: '2027-01-14' };
    const outside = { ...boundary, to: '2027-01-15' };
    expect(lighthouseMcpFeedQuerySchema.safeParse(boundary).success).toBe(true);
    expect(lighthouseMcpFeedQuerySchema.safeParse(outside).success).toBe(false);
    expect(cohortCoachFeedQuerySchema.safeParse(outside).success).toBe(true);
  });

  it('serializes the delegated response without profile or comment detail', () => {
    expect(lighthouseMcpFeedResponseSchema.parse({
      perspective: 'coach', total: 1, snapshot, pendingResponseCount: 0,
      items: [{
        id: '1', checkinDate: '2026-11-01', note: '原文', commentCount: 1,
        practice: { title: '練習', id: 'practice-id' },
        user: { id: 'profile-id', name: '教練可見學員姓名', photoUrl: 'https://example.invalid/photo' },
        commentPreview: [{ content: '私人留言' }],
      }],
    })).toEqual({
      perspective: 'coach', total: 1, snapshot,
      items: [{
        id: '1', checkinDate: '2026-11-01', note: '原文', commentCount: 1,
        practice: { title: '練習' }, user: { name: '教練可見學員姓名' },
      }],
    });
  });

  it.each([
    { from: dateRange.from },
    { to: dateRange.to },
    { from: dateRange.to, to: dateRange.from },
    { ...dateRange, from: '2026-11-31' },
    { ...dateRange, from: '0000-01-01' },
    { ...dateRange, snapshot: 'not-a-snapshot' },
    { snapshot },
  ])('rejects the invalid date or snapshot query %j', input => {
    expect(cohortCoachFeedQuerySchema.safeParse(input).success).toBe(false);
  });
});
