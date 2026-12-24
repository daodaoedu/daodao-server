import express from 'express';
import jwt from 'jsonwebtoken';
import request, { type Test } from 'supertest';
import { prismaMock } from '@tests/utils/prisma-mock';

jest.mock('@/services/database/prisma.service', () => ({ prisma: prismaMock }));

import { activityService } from '@/services/activity.service';
import { deriveJoinability } from '@/services/cohort-run-state';
import { globalErrorHandler, NotFoundError } from '@/middleware/error.middleware';
import activityRoutes from '@/routes/activity.routes';

const TOKEN = '123e4567-e89b-12d3-a456-426614174000';
const activityRow = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  display_name: '2026 秋季讀書會',
  tagline: null,
  start_date: new Date('2026-09-15T00:00:00.000Z'),
  end_date: new Date('2026-10-15T00:00:00.000Z'),
  join_deadline: null,
  join_token: TOKEN,
  join_paused: false,
  capacity: null,
  invite_message: '歡迎加入',
  show_invite_message_on_signup: true,
  interaction_modes: ['sync'],
  fee_type: 'free',
  fee_amount: null,
  signup_method: 'island_form',
  external_signup_url: null,
  location: null,
  meeting_url: null,
  status: 'published',
  visibility: 'public',
  cohort_sessions: [],
  program: { name: '線上讀書會', description: '每週二讀一章', kind: 'lighthouse', archived_at: null, deleted_at: null, organization_id: 10, organization: { id: 10, name: '燈塔工作室', bio: null, external_link: null, status: 'active' } },
  ...overrides
});

const setupListMocks = (activeRows: unknown[] = [], endedRows: unknown[] = [], joinedCount = 0, joinedByUser = false) => {
  prismaMock.cohorts.findMany
    .mockResolvedValueOnce(activeRows as never)
    .mockResolvedValueOnce(endedRows as never);
  prismaMock.cohort_enrollments.groupBy.mockResolvedValue(
    joinedCount === 0 ? [] : ([{ cohort_id: 1, _count: { id: joinedCount } }] as never)
  );
  // resolveHosts: enrollment owners
  prismaMock.cohort_enrollments.findMany.mockResolvedValueOnce([] as never);
  // resolveHosts: org owners (layer 2 fallback)
  prismaMock.organization_members.findMany.mockResolvedValueOnce([] as never);
  // templateCount
  prismaMock.cohort_templates.groupBy.mockResolvedValue([] as never);
  // user joined
  if (joinedByUser) {
    prismaMock.cohort_enrollments.findMany.mockResolvedValueOnce([{ cohort_id: 1 }] as never);
  }
};

describe('deriveJoinability', () => {
  const base = { start_date: new Date('2026-09-15T00:00:00.000Z'), end_date: new Date('2026-10-15T00:00:00.000Z'), join_deadline: null, capacity: null, join_paused: false };
  const now = new Date('2026-09-01T00:00:00.000Z');

  it('join_paused 視為暫停加入', () => {
    expect(deriveJoinability({ ...base, join_paused: true }, 0, now)).toEqual({ canJoin: false, unavailableReason: 'paused' });
  });

  it('結束優先於暫停', () => {
    expect(deriveJoinability({ ...base, join_paused: true }, 0, new Date('2026-11-01T00:00:00.000Z'))).toEqual({ canJoin: false, unavailableReason: 'ended' });
  });

  it('暫停優先於額滿', () => {
    expect(deriveJoinability({ ...base, join_paused: true, capacity: 1 }, 1, now)).toEqual({ canJoin: false, unavailableReason: 'paused' });
  });

  it('以 Asia/Taipei 日曆日判斷：結束日當天台灣 23:00（UTC 15:00）仍可加入', () => {
    expect(deriveJoinability(base, 0, new Date('2026-10-15T15:00:00.000Z'))).toEqual({ canJoin: true, unavailableReason: null });
  });

  it('以 Asia/Taipei 日曆日判斷：結束日隔天台灣 00:30（UTC 前一日 16:30）已結束', () => {
    expect(deriveJoinability(base, 0, new Date('2026-10-15T16:30:00.000Z'))).toEqual({ canJoin: false, unavailableReason: 'ended' });
  });
});

describe('activityService.list', () => {
  const now = new Date('2026-09-01T00:00:00.000Z');

  it('回傳 data + meta 結構', async () => {
    setupListMocks();
    const result = await activityService.list(null, undefined, now);
    expect(result).toHaveProperty('data');
    expect(result).toHaveProperty('meta');
    expect(result.meta).toEqual({ endedLimit: 24, endedTruncated: false });
  });

  it('只查公開、已發佈的燈塔期，未登入回傳 isJoined=false', async () => {
    setupListMocks([activityRow({ location: 'Members-only venue' })], [], 5);
    const { data } = await activityService.list(null, undefined, now);
    expect(data[0]).toMatchObject({ location: null, hasLocation: true });
    expect(data[0]).toMatchObject({ id: 1, organizationName: '燈塔工作室', participantCount: 5, isJoined: false, canJoin: true, runStatus: 'upcoming' });
  });

  it('暫停加入時 unavailableReason=paused 且不回傳 joinToken', async () => {
    setupListMocks([activityRow({ join_paused: true })]);
    const { data } = await activityService.list(null, undefined, now);
    expect(data[0]).toMatchObject({ canJoin: false, unavailableReason: 'paused', joinToken: null });
  });

  it('額滿時不回傳 joinToken', async () => {
    setupListMocks([activityRow({ capacity: 3 })], [], 3);
    const { data } = await activityService.list(null, undefined, now);
    expect(data[0]).toMatchObject({ canJoin: false, unavailableReason: 'full', joinToken: null });
  });
});

describe('public activity index', () => {
  it('paginates across all eligible cohorts without the discovery date cutoff', async () => {
    prismaMock.cohorts.findMany.mockResolvedValueOnce(
      Array.from({ length: 1001 }, (_, index) => ({ id: index + 1 })) as never
    ).mockResolvedValueOnce([{ id: 1001 }] as never);
    const app = express();
    app.use('/api/v1/activities', activityRoutes);
    app.use(globalErrorHandler);

    const first = await request(app).get('/api/v1/activities/index').expect(200);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.body.data.ids).toHaveLength(1000);
    expect(first.body.data.nextAfterId).toBe(1000);

    const second = await request(app).get('/api/v1/activities/index?afterId=1000').expect(200);
    expect(second.body.data).toEqual({ ids: [1001], nextAfterId: null });
    expect(prismaMock.cohorts.findMany).toHaveBeenLastCalledWith({
      where: {
        id: { gt: 1000 },
        status: 'published',
        visibility: 'public',
        program: { kind: 'lighthouse', archived_at: null, deleted_at: null, organization: { status: 'active' } }
      },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: 1001
    });

    await request(app).get('/api/v1/activities/index?afterId=2147483648').expect(400);
    expect(prismaMock.cohorts.findMany).toHaveBeenCalledTimes(2);
  });
});

describe('activityService.getDetail', () => {
  const now = new Date('2026-09-01T00:00:00.000Z');

  const setupDetailMocks = (row: unknown, joinedCount = 0) => {
    prismaMock.cohorts.findUnique.mockResolvedValue(row as never);
    prismaMock.cohort_enrollments.groupBy.mockResolvedValue(
      joinedCount === 0 ? [] : ([{ cohort_id: 1, _count: { id: joinedCount } }] as never)
    );
    prismaMock.cohort_enrollments.findMany.mockResolvedValue([] as never);
    prismaMock.organization_members.findMany.mockResolvedValue([] as never);
    prismaMock.cohort_templates.groupBy.mockResolvedValue([] as never);
  };

  it('回傳組織資訊與邀請文案', async () => {
    setupDetailMocks(activityRow(), 2);
    const detail = await activityService.getDetail(1, null, now);
    expect(detail).toMatchObject({ organization: { name: '燈塔工作室', bio: null, externalLink: null }, inviteMessage: '歡迎加入', participantCount: 2 });
  });

  it('不向訪客回傳未公開的邀請文案', async () => {
    setupDetailMocks(activityRow({ show_invite_message_on_signup: false }));
    const detail = await activityService.getDetail(1, null, now);
    expect(detail.inviteMessage).toBeNull();
  });

  it.each([
    ['private 期', { visibility: 'private' }],
    ['草稿期', { status: 'draft' }],
    ['共同挑戰期', { program: { ...activityRow().program, kind: 'challenge' } }],
    ['已封存計畫', { program: { ...activityRow().program, archived_at: new Date('2026-08-01T00:00:00.000Z') } }],
    ['已停權組織', { program: { ...activityRow().program, organization: { ...activityRow().program.organization, status: 'suspended' } } }]
  ])('%s 回 404', async (_label, overrides) => {
    setupDetailMocks(activityRow(overrides));
    await expect(activityService.getDetail(1, null, now)).rejects.toBeInstanceOf(NotFoundError);
  });

  it.each([null, 42])('未加入的使用者（%s）只取得會議連結已設定的狀態', async (userId) => {
    setupDetailMocks(activityRow({ meeting_url: 'https://example.com/meeting' }));
    const detail = await activityService.getDetail(1, userId, now);
    expect(detail).toMatchObject({ isJoined: false, hasMeetingUrl: true, meetingUrl: null });
  });

  it('已加入的使用者可以取得會議連結', async () => {
    const meetingUrl = 'https://example.com/meeting';
    setupDetailMocks(activityRow({ meeting_url: meetingUrl }));
    prismaMock.cohort_enrollments.findMany.mockResolvedValueOnce([{ cohort_id: 1 }] as never);
    const detail = await activityService.getDetail(1, 42, now);
    expect(prismaMock.cohort_enrollments.findMany).toHaveBeenCalledWith({
      where: { cohort_id: { in: [1] }, user_id: 42, status: 'joined' },
      select: { cohort_id: true }
    });
    expect(detail).toMatchObject({ isJoined: true, hasMeetingUrl: true, meetingUrl });
  });

  it('透過 HTTP 只向目前已加入的成員回傳連結，且不快取回應', async () => {
    const meetingUrl = 'https://example.com/meeting';
    const members = new Set([42, 43]);
    const location = 'Members-only venue';
    setupDetailMocks(activityRow({ meeting_url: meetingUrl, location }));
    const app = express();
    app.use('/api/v1/activities', activityRoutes);
    app.use(globalErrorHandler);

    /** 透過既有 optionalAuth 驗證測試簽發的令牌。 */
    const readDetail = (userId: number | null): Test => {
      const call = request(app).get('/api/v1/activities/1');
      if (userId === null) return call;

      prismaMock.cohort_enrollments.findMany.mockResolvedValueOnce(
        members.has(userId) ? [{ cohort_id: 1 }] as never : []
      );
      return call.set('Authorization', `Bearer ${jwt.sign({ id: userId }, process.env.JWT_SECRET as string)}`);
    };

    for (const userId of [42, 43, 44, null]) {
      const isJoined = userId !== null && members.has(userId);
      const result = await readDetail(userId).expect(200).expect('Cache-Control', 'private, no-store');
      expect(result.body.data).toMatchObject({
        isJoined, hasMeetingUrl: true, meetingUrl: isJoined ? meetingUrl : null,
        hasLocation: true, location: isJoined ? location : null
      });
      if (!isJoined) {
        expect(result.text).not.toContain(meetingUrl);
        expect(result.text).not.toContain(location);
      }
    }

    members.delete(42);
    const formerMember = await readDetail(42).expect(200).expect('Cache-Control', 'private, no-store');
    expect(formerMember.body.data).toMatchObject({
      isJoined: false, hasMeetingUrl: true, meetingUrl: null
    });
    expect(formerMember.text).not.toContain(meetingUrl);
    expect(formerMember.text).not.toContain(location);
  });

  it('沒有會議連結時回傳未設定', async () => {
    setupDetailMocks(activityRow());
    const detail = await activityService.getDetail(1, null, now);
    expect(detail).toMatchObject({ hasMeetingUrl: false, meetingUrl: null });
  });

  it('已結束仍可查看', async () => {
    setupDetailMocks(activityRow());
    const detail = await activityService.getDetail(1, null, new Date('2026-11-01T00:00:00.000Z'));
    expect(detail).toMatchObject({ runStatus: 'ended', canJoin: false, unavailableReason: 'ended', joinToken: null });
  });
});
