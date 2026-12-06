/**
 * 實踐總結頁（daodao#598）服務測試
 *
 * 從需求推導預期值：
 * - FR-010：私人或未結束的總結對訪客不可用（404）；本人開未結束實踐要能分辨（409 PRACTICE_NOT_ENDED）
 * - FR-009：訪客資料永不含兩題私人回顧
 * - FR-011：隱藏照片／文字只影響訪客；成長足跡與實踐天數保留
 * - FR-016／Q-003：首次開啟只慶祝一次（跨裝置）
 */
import { prismaMock } from '@tests/utils/prisma-mock';

jest.mock('@/services/database/prisma.service', () => ({ prisma: prismaMock }));
jest.mock('@/services/logging/logger.service', () => ({
  loggerService: { info: jest.fn(), error: jest.fn(), warn: jest.fn() }
}));

import {
  getPracticeSummary,
  updateSummarySettings,
  recordSummaryFirstView,
  filterCheckinsForVisitor,
  isPracticeEnded,
  toCheckinIdList,
  computeSummaryStats
} from '@/services/practice-summary.service';
import { practiceSummaryApiResponseSchema, patchSummarySettingsSchema } from '@/validators/practice.validators';

const OWNER_ID = 42;
const OTHER_ID = 7;
const PRACTICE_ID = 900;

const practiceRow = (overrides: Record<string, unknown> = {}) => ({
  external_id: '11111111-1111-4111-8111-111111111111',
  user_id: OWNER_ID,
  title: '每日閱讀',
  status: 'completed',
  start_date: new Date('2024-01-01T00:00:00Z'),
  end_date: new Date('2024-01-14T00:00:00Z'),
  duration_days: 14,
  created_at: new Date('2023-12-31T00:00:00Z'),
  deleted_at: null,
  expected_outcome: '養成閱讀習慣',
  expected_outcome_shared: false,
  reflection: 'OWNER-ONLY-REFLECTION',
  next_intent: 'OWNER-ONLY-NEXT-INTENT',
  summary_public: true,
  summary_hidden_photo_checkin_ids: [1],
  summary_hidden_note_checkin_ids: [2, 3],
  summary_first_viewed_at: null,
  users: { external_id: 'user-uuid', nickname: '小島', contacts: { photo_url: 'https://img/avatar.png' } },
  cohorts: { display_name: '冬季場', program: { organization: { name: '島島學院' } } },
  ...overrides
});

// 1：只有照片（照片被隱藏 → 整筆排除）
// 2：照片＋文字（文字被隱藏 → 留照片）
// 3：只有文字（文字被隱藏 → 整筆排除）
// 4：未隱藏
const checkinRows = [
  { id: 1, checkin_date: new Date('2024-01-02T00:00:00Z'), mood: 'happy', note: null, image_urls: ['https://img/1.jpg'], created_at: new Date('2024-01-02T10:00:00Z') },
  { id: 2, checkin_date: new Date('2024-01-03T00:00:00Z'), mood: 'good', note: 'HIDDEN-NOTE-2', image_urls: ['https://img/2.jpg'], created_at: new Date('2024-01-03T10:00:00Z') },
  { id: 3, checkin_date: new Date('2024-01-03T00:00:00Z'), mood: 'happy', note: 'HIDDEN-NOTE-3', image_urls: [], created_at: new Date('2024-01-03T11:00:00Z') },
  { id: 4, checkin_date: new Date('2024-01-05T00:00:00Z'), mood: null, note: '看得到的打卡', image_urls: [], created_at: new Date('2024-01-05T10:00:00Z') }
];

const mockPractice = (overrides: Record<string, unknown> = {}) => {
  prismaMock.practices.findUnique.mockResolvedValue(practiceRow(overrides) as never);
  prismaMock.practice_checkins.findMany.mockResolvedValue(checkinRows as never);
  prismaMock.entity_tags.findMany.mockResolvedValue([
    { entity_id: 1, tags: { name: '專注' } },
    { entity_id: 2, tags: { name: '專注' } },
    { entity_id: 4, tags: { name: '放鬆' } }
  ] as never);
};

describe('getPracticeSummary — 訪客權限（FR-010）', () => {
  it('總結為私人時，未登入訪客與他人都拿到 404', async () => {
    mockPractice({ summary_public: false });
    await expect(getPracticeSummary(PRACTICE_ID)).rejects.toMatchObject({ statusCode: 404 });
    await expect(getPracticeSummary(PRACTICE_ID, OTHER_ID)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('實踐尚未結束時，即使總結已公開，訪客仍拿到 404', async () => {
    mockPractice({ status: 'active', end_date: new Date('2099-01-01T00:00:00Z'), summary_public: true });
    await expect(getPracticeSummary(PRACTICE_ID)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('結束日已過但排程尚未把狀態改成 completed，也視為已結束', async () => {
    mockPractice({ status: 'active', end_date: new Date('2024-01-14T00:00:00Z') });
    const result = await getPracticeSummary(PRACTICE_ID);
    expect(result.data.viewer).toBe('visitor');
  });

  it('已刪除的實踐對任何人都是 404', async () => {
    mockPractice({ deleted_at: new Date('2024-02-01T00:00:00Z') });
    await expect(getPracticeSummary(PRACTICE_ID, OWNER_ID)).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe('getPracticeSummary — 訪客內容（FR-009、FR-011）', () => {
  it('訪客回應經過 API schema 後，不含任何私人回顧或隱藏清單', async () => {
    mockPractice();
    const body = practiceSummaryApiResponseSchema.parse(await getPracticeSummary(PRACTICE_ID, OTHER_ID)) as { data: Record<string, unknown> };
    const json = JSON.stringify(body);

    expect(body.data.viewer).toBe('visitor');
    expect(body.data).not.toHaveProperty('owner');
    for (const key of ['reflection', 'nextIntent', 'insightFeedback', 'selectedCheckInIds', 'hiddenPhotoCheckinIds', 'hiddenNoteCheckinIds']) {
      expect(json).not.toContain(`"${key}"`);
    }
    expect(json).not.toContain('OWNER-ONLY-REFLECTION');
    expect(json).not.toContain('OWNER-ONLY-NEXT-INTENT');
  });

  it('訪客看不到被隱藏的照片與文字；因此沒有內容的打卡整筆排除', async () => {
    mockPractice();
    const { data } = await getPracticeSummary(PRACTICE_ID);
    const json = JSON.stringify(data);

    expect(json).not.toContain('https://img/1.jpg');
    expect(json).not.toContain('HIDDEN-NOTE-2');
    expect(json).not.toContain('HIDDEN-NOTE-3');
    expect(data.checkins.map(c => c.id)).toEqual([2, 4]);
    expect(data.checkins[0]).toMatchObject({ id: 2, note: null, imageUrls: ['https://img/2.jpg'] });
  });

  it('成長足跡與實踐天數不因隱藏而減少', async () => {
    mockPractice();
    const { data } = await getPracticeSummary(PRACTICE_ID);
    expect(data.stats).toMatchObject({
      checkinCount: 4,
      checkinDays: 3,
      practiceDays: 14,
      moodCounts: { happy: 2, good: 1 }
    });
    expect(data.stats.tagFrequencies).toEqual([{ tag: '專注', count: 2 }, { tag: '放鬆', count: 1 }]);
  });

  it('最初的目標只在本人選擇分享時才給訪客', async () => {
    mockPractice({ expected_outcome_shared: false });
    expect((await getPracticeSummary(PRACTICE_ID)).data.practice.expectedOutcome).toBeNull();
    mockPractice({ expected_outcome_shared: true });
    expect((await getPracticeSummary(PRACTICE_ID)).data.practice.expectedOutcome).toBe('養成閱讀習慣');
  });
});

describe('getPracticeSummary — 本人', () => {
  it('全程零打卡仍可讀到總結，統計為零且兩題未填時為空', async () => {
    mockPractice({ reflection: null, next_intent: null });
    prismaMock.practice_checkins.findMany.mockResolvedValue([]);
    const result = await getPracticeSummary(PRACTICE_ID, OWNER_ID);
    expect(practiceSummaryApiResponseSchema.safeParse(result).success).toBe(true);
    const { data } = result;
    expect(data.checkins).toEqual([]);
    expect(data.stats).toEqual({ checkinCount: 0, checkinDays: 0, practiceDays: 14, moodCounts: {}, tagFrequencies: [] });
    expect(data.owner).toMatchObject({ reflection: null, nextIntent: null });
  });

  it('本人看到全部打卡原文、私人回顧、分享設定與場次／組織名稱', async () => {
    mockPractice({ summary_public: false });
    const { data } = await getPracticeSummary(PRACTICE_ID, OWNER_ID);

    expect(data.viewer).toBe('owner');
    expect(data.checkins.map(c => c.id)).toEqual([1, 2, 3, 4]);
    expect(data.checkins.find(c => c.id === 2)).toMatchObject({ note: 'HIDDEN-NOTE-2', imageUrls: ['https://img/2.jpg'] });
    expect(data.owner).toEqual({
      reflection: 'OWNER-ONLY-REFLECTION',
      nextIntent: 'OWNER-ONLY-NEXT-INTENT',
      summaryPublic: false,
      hiddenPhotoCheckinIds: [1],
      hiddenNoteCheckinIds: [2, 3],
      hasViewedSummary: false
    });
    expect(data.practice).toMatchObject({
      expectedOutcome: '養成閱讀習慣',
      cohortName: '冬季場',
      organizationName: '島島學院',
      owner: { name: '小島', avatar: 'https://img/avatar.png' }
    });
  });

  it('個人實踐沒有場次／組織時為 null', async () => {
    mockPractice({ cohorts: null });
    const { data } = await getPracticeSummary(PRACTICE_ID, OWNER_ID);
    expect(data.practice.cohortName).toBeNull();
    expect(data.practice.organizationName).toBeNull();
  });

  it('本人開啟尚未結束的實踐回 409 PRACTICE_NOT_ENDED，前端可據此導回詳情', async () => {
    mockPractice({ status: 'active', end_date: new Date('2099-01-01T00:00:00Z') });
    await expect(getPracticeSummary(PRACTICE_ID, OWNER_ID)).rejects.toMatchObject({
      statusCode: 409,
      errors: { reason: 'PRACTICE_NOT_ENDED' }
    });
  });
});

describe('updateSummarySettings', () => {
  const ownedEnded = { user_id: OWNER_ID, deleted_at: null, status: 'completed', end_date: new Date('2024-01-14T00:00:00Z'), created_at: null, duration_days: 14 };

  it('非本人回 403 且不寫入', async () => {
    prismaMock.practices.findUnique.mockResolvedValue(ownedEnded as never);
    await expect(updateSummarySettings(PRACTICE_ID, OTHER_ID, { summaryPublic: true })).rejects.toMatchObject({ statusCode: 403 });
    expect(prismaMock.practices.update).not.toHaveBeenCalled();
  });

  it('含有不屬於此實踐的打卡 ID 時回 400 且不寫入', async () => {
    prismaMock.practices.findUnique.mockResolvedValue(ownedEnded as never);
    prismaMock.practice_checkins.count.mockResolvedValue(1 as never);
    await expect(updateSummarySettings(PRACTICE_ID, OWNER_ID, { hiddenPhotoCheckinIds: [1, 999] })).rejects.toMatchObject({ statusCode: 400 });
    expect(prismaMock.practices.update).not.toHaveBeenCalled();
  });

  it('實踐尚未結束時不能設定（409）', async () => {
    prismaMock.practices.findUnique.mockResolvedValue({ ...ownedEnded, status: 'active', end_date: new Date('2099-01-01T00:00:00Z') } as never);
    await expect(updateSummarySettings(PRACTICE_ID, OWNER_ID, { summaryPublic: true })).rejects.toMatchObject({ statusCode: 409 });
  });

  it('本人更新後回傳最新設定，重複 ID 只存一次', async () => {
    prismaMock.practices.findUnique.mockResolvedValue(ownedEnded as never);
    prismaMock.practice_checkins.count.mockResolvedValue(2 as never);
    prismaMock.practices.update.mockResolvedValue({
      summary_public: true, summary_hidden_photo_checkin_ids: [1], summary_hidden_note_checkin_ids: [2]
    } as never);

    const result = await updateSummarySettings(PRACTICE_ID, OWNER_ID, {
      summaryPublic: true, hiddenPhotoCheckinIds: [1, 1], hiddenNoteCheckinIds: [2]
    });

    expect(result.data).toEqual({ summaryPublic: true, hiddenPhotoCheckinIds: [1], hiddenNoteCheckinIds: [2] });
    expect(prismaMock.practices.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: PRACTICE_ID },
      data: expect.objectContaining({ summary_public: true, summary_hidden_photo_checkin_ids: [1], summary_hidden_note_checkin_ids: [2] })
    }));
  });

  it('請求 schema 拒絕非整數 ID，並去除重複', () => {
    expect(patchSummarySettingsSchema.safeParse({ hiddenPhotoCheckinIds: ['abc'] }).success).toBe(false);
    expect(patchSummarySettingsSchema.safeParse({ hiddenNoteCheckinIds: [0] }).success).toBe(false);
    expect(patchSummarySettingsSchema.parse({ hiddenNoteCheckinIds: [3, 3, 5] })).toEqual({ hiddenNoteCheckinIds: [3, 5] });
  });
});

describe('recordSummaryFirstView（FR-016）', () => {
  const ownedEnded = { user_id: OWNER_ID, deleted_at: null, status: 'completed', end_date: new Date('2024-01-14T00:00:00Z'), created_at: null, duration_days: 14 };

  it('第一次回 true，之後回 false（以條件式更新判斷）', async () => {
    prismaMock.practices.findUnique.mockResolvedValue(ownedEnded as never);
    let viewedAt: Date | null = null;
    prismaMock.practices.updateMany.mockImplementation((async (args: { where: { summary_first_viewed_at?: null } }) => {
      if (args.where.summary_first_viewed_at === null && viewedAt === null) {
        viewedAt = new Date();
        return { count: 1 };
      }
      return { count: 0 };
    }) as never);

    expect((await recordSummaryFirstView(PRACTICE_ID, OWNER_ID)).data).toEqual({ shouldCelebrate: true });
    expect((await recordSummaryFirstView(PRACTICE_ID, OWNER_ID)).data).toEqual({ shouldCelebrate: false });
  });

  it('非本人回 403 且不寫入首次觀看時間', async () => {
    prismaMock.practices.findUnique.mockResolvedValue(ownedEnded as never);
    await expect(recordSummaryFirstView(PRACTICE_ID, OTHER_ID)).rejects.toMatchObject({ statusCode: 403 });
    expect(prismaMock.practices.updateMany).not.toHaveBeenCalled();
  });
});

describe('filterCheckinsForVisitor', () => {
  it('本人沒有隱藏任何內容的純心情打卡仍保留', () => {
    const moodOnly = { id: 9, checkinDate: '2024-01-09', mood: 'good' as const, note: null, imageUrls: [], tags: [], createdAt: '2024-01-09T00:00:00.000Z' };
    expect(filterCheckinsForVisitor([moodOnly], [], [])).toEqual([moodOnly]);
  });
});

describe('總結資料邊界', () => {
  it('草稿即使日期已過仍不可看總結；completed 不需等待日期', () => {
    expect(isPracticeEnded({ status: 'draft', end_date: new Date('2024-01-01'), created_at: null, duration_days: 14 })).toBe(false);
    expect(isPracticeEnded({ status: 'completed', end_date: new Date('2099-01-01'), created_at: null, duration_days: 14 })).toBe(true);
  });

  it('JSONB 隱藏清單只保留有效的正整數打卡 ID', () => {
    expect(toCheckinIdList([1, '2', 0, -1, 1.5, 'bad', null, true, {}])).toEqual([1, 2]);
    expect(toCheckinIdList(null)).toEqual([]);
  });

  it('缺少起訖日期時以實踐設定天數顯示；都沒有則不捏造天數', () => {
    expect(computeSummaryStats([], null, null, 30).practiceDays).toBe(30);
    expect(computeSummaryStats([], null, null, null).practiceDays).toBeNull();
  });
});
