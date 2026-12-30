/**
 * Notification Weekly Worker Unit Tests
 *
 * 涵蓋範圍：
 * - getWeeklyRange：週一~週日 UTC 範圍計算正確
 * - 空週次：無事件時不發送
 * - 事件類型統計正確（Reaction, Comment, UserFollowed+PracticeFollowed, Connect）
 * - 偏好設定過濾
 * - 無 email 地址 → 跳過
 * - 正確呼叫 sendEmail
 * - 單一 recipient 失敗不影響其餘
 */

import { prismaMock } from '@tests/utils/prisma-mock';

jest.mock('@/services/database/prisma.service', () => ({
  prisma: prismaMock,
}));

jest.mock('@/services/logging/logger.service', () => ({
  loggerService: {
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('@/queues/connection', () => ({
  getQueueConnection: jest.fn().mockReturnValue({}),
}));

jest.mock('@/queues/notification.queue', () => ({
  NOTIFICATION_WEEKLY_QUEUE_NAME: 'notification-weekly',
}));

const mockSendEmail = jest.fn().mockResolvedValue({ success: true });

jest.mock('@/services/email/email.service', () => ({
  emailService: { sendEmail: mockSendEmail },
}));

jest.mock('@/services/email/notification-weekly-template', () => ({
  generateWeeklyDigestSubject: jest.fn().mockReturnValue('本週摘要'),
  generateWeeklyDigestHtml: jest.fn().mockReturnValue('<html>weekly</html>'),
}));

jest.mock('@/services/notification-unsubscribe.service', () => ({
  generateUnsubscribeUrl: jest.fn().mockReturnValue('https://daodao.cc/unsubscribe'),
  generateSettingsUrl: jest.fn().mockReturnValue('https://daodao.cc/settings/notifications'),
}));

// ─── 捕獲 processor ───────────────────────────────────────────────────────────

let capturedProcessor: ((job: { id: string }) => Promise<void>) | null = null;

const mockWorkerInstance = {
  on: jest.fn().mockReturnThis(),
  close: jest.fn().mockResolvedValue(undefined),
};

jest.mock('bullmq', () => ({
  Worker: jest.fn().mockImplementation(
    (_name: string, processor: (job: { id: string }) => Promise<void>) => {
      capturedProcessor = processor;
      return mockWorkerInstance;
    },
  ),
}));

import { createNotificationWeeklyWorker } from '@/queues/notification-weekly.worker';
import { loggerService } from '@/services/logging/logger.service';

// ============================================================================
// Helpers
// ============================================================================

const makeJob = (id = 'job-weekly-1') => ({ id });

const makeWeeklyEvent = (type: string, recipientId = 2) => ({
  recipient_id: recipientId,
  type,
  priority: 'P1',
});

const makeRecipient = (overrides: Record<string, unknown> = {}) => ({
  nickname: 'Alice',
  contacts: { email: 'alice@example.com' },
  ...overrides,
});

// ============================================================================
// Setup
// ============================================================================

describe('NotificationWeeklyWorker', () => {
  beforeAll(() => {
    createNotificationWeeklyWorker();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  // --------------------------------------------------------------------------
  // 空週次
  // --------------------------------------------------------------------------

  describe('空週次', () => {
    it('本週無事件時不發送 email', async () => {
      prismaMock.notification_events.findMany.mockResolvedValue([]);

      await capturedProcessor!(makeJob());

      expect(mockSendEmail).not.toHaveBeenCalled();
    });

    it('空週次時 log info 跳過', async () => {
      prismaMock.notification_events.findMany.mockResolvedValue([]);

      await capturedProcessor!(makeJob());

      expect(loggerService.info).toHaveBeenCalledWith(
        expect.stringContaining('No events this week'),
        expect.anything(),
      );
    });
  });

  // --------------------------------------------------------------------------
  // 統計正確性
  // --------------------------------------------------------------------------

  describe('事件類型統計', () => {
    it('零互動且無打卡時，週報列出符合偏好的新實踐並直連實踐頁', async () => {
      const template = jest.requireActual<typeof import('@/services/email/notification-weekly-template')>(
        '@/services/email/notification-weekly-template',
      );
      const { generateWeeklyDigestHtml } = jest.requireMock('@/services/email/notification-weekly-template');
      generateWeeklyDigestHtml.mockImplementationOnce(template.generateWeeklyDigestHtml);
      // These calls return selected relations rather than the default scalar Prisma models.
      prismaMock.notification_events.findMany.mockResolvedValue([
        { ...makeWeeklyEvent('Comment'), users_notification_events_actor_idTousers: { nickname: '停用留言者' } },
        { ...makeWeeklyEvent('PracticeCreated'), entity_type: 'practice', entity_id: 42,
          users_notification_events_actor_idTousers: { nickname: '小禾' } },
      ] as unknown as Awaited<ReturnType<typeof prismaMock.notification_events.findMany>>);
      prismaMock.notification_preferences.findMany.mockResolvedValue([
        { notification_type: 'Comment', is_enabled: false },
      ] as Awaited<ReturnType<typeof prismaMock.notification_preferences.findMany>>);
      prismaMock.users.findUnique.mockResolvedValue(makeRecipient() as unknown as Awaited<ReturnType<typeof prismaMock.users.findUnique>>);
      prismaMock.practices.findMany.mockResolvedValueOnce([
        { id: 42, external_id: 'example-id', title: '每週練習一次水彩' },
      ] as Awaited<ReturnType<typeof prismaMock.practices.findMany>>).mockResolvedValueOnce([]);

      await capturedProcessor!(makeJob());

      const html = mockSendEmail.mock.calls[0][0].html;
      expect(html).toContain('<strong>小禾</strong> 建立了新的主題實踐 《每週練習一次水彩》');
      expect(html).toMatch(/href="https?:\/\/[^"]+\/practices\/example-id"[^>]*>前往查看/);
      expect(html).not.toContain('停用留言者');
    });

    it.each([
      ['Connect', '【島島阿學】Alice，這週你有新的社群互動', true],
      ['PracticeFollowed', '【島島阿學】Alice，這週你有新的社群互動', true],
      ['PracticeCreated', '【島島阿學】Alice，島島陪你回顧這一週 🌿', false],
    ])('%s 的週報主旨與互動區塊符合統計', async (type, subject, hasStats) => {
      const template = jest.requireMock('@/services/email/notification-weekly-template');
      const actualTemplate = jest.requireActual<typeof import('@/services/email/notification-weekly-template')>(
        '@/services/email/notification-weekly-template',
      );
      template.generateWeeklyDigestSubject.mockImplementationOnce(actualTemplate.generateWeeklyDigestSubject);
      template.generateWeeklyDigestHtml.mockImplementationOnce(actualTemplate.generateWeeklyDigestHtml);
      prismaMock.notification_events.findMany.mockResolvedValue([makeWeeklyEvent(type)] as any);
      prismaMock.notification_preferences.findMany.mockResolvedValue([]);
      prismaMock.users.findUnique.mockResolvedValue(makeRecipient() as any);
      prismaMock.practices.findMany.mockResolvedValue([]);

      await capturedProcessor!(makeJob());

      expect(mockSendEmail).toHaveBeenCalledWith(expect.objectContaining({ subject }));
      const html = mockSendEmail.mock.calls[0][0].html;
      if (hasStats) {
        expect(html).toContain('本週社群互動');
        expect(html).toContain('新增追蹤');
      } else {
        expect(html).not.toContain('本週社群互動');
      }
    });
    it('Reaction 統計計入 stats.reactions', async () => {
      const { generateWeeklyDigestSubject } = require('@/services/email/notification-weekly-template');
      const { generateWeeklyDigestHtml } = require('@/services/email/notification-weekly-template');

      prismaMock.notification_events.findMany.mockResolvedValue([
        makeWeeklyEvent('Reaction'),
        makeWeeklyEvent('Reaction'),
        makeWeeklyEvent('Reaction'),
      ] as any);
      prismaMock.notification_preferences.findMany.mockResolvedValue([]);
      prismaMock.users.findUnique.mockResolvedValue(makeRecipient() as any);
      prismaMock.practices.findMany.mockResolvedValue([]);

      await capturedProcessor!(makeJob());

      const callArg = (generateWeeklyDigestHtml as jest.Mock).mock.calls[0][0];
      expect(callArg.stats.reactions).toBe(3);
    });

    it('Comment 統計計入 stats.comments', async () => {
      const { generateWeeklyDigestHtml } = require('@/services/email/notification-weekly-template');

      prismaMock.notification_events.findMany.mockResolvedValue([
        makeWeeklyEvent('Comment'),
        makeWeeklyEvent('Comment'),
      ] as any);
      prismaMock.notification_preferences.findMany.mockResolvedValue([]);
      prismaMock.users.findUnique.mockResolvedValue(makeRecipient() as any);
      prismaMock.practices.findMany.mockResolvedValue([]);

      await capturedProcessor!(makeJob());

      const callArg = (generateWeeklyDigestHtml as jest.Mock).mock.calls[0][0];
      expect(callArg.stats.comments).toBe(2);
    });

    it('UserFollowed + PracticeFollowed 合併計入 stats.newFollowers', async () => {
      const { generateWeeklyDigestHtml } = require('@/services/email/notification-weekly-template');

      prismaMock.notification_events.findMany.mockResolvedValue([
        makeWeeklyEvent('UserFollowed'),
        makeWeeklyEvent('UserFollowed'),
        makeWeeklyEvent('PracticeFollowed'),
      ] as any);
      prismaMock.notification_preferences.findMany.mockResolvedValue([]);
      prismaMock.users.findUnique.mockResolvedValue(makeRecipient() as any);
      prismaMock.practices.findMany.mockResolvedValue([]);

      await capturedProcessor!(makeJob());

      const callArg = (generateWeeklyDigestHtml as jest.Mock).mock.calls[0][0];
      expect(callArg.stats.newFollowers).toBe(3);
    });

    it('Connect 計入 stats.connectRequests', async () => {
      const { generateWeeklyDigestHtml } = require('@/services/email/notification-weekly-template');

      prismaMock.notification_events.findMany.mockResolvedValue([
        makeWeeklyEvent('Connect'),
        makeWeeklyEvent('Connect'),
      ] as any);
      prismaMock.notification_preferences.findMany.mockResolvedValue([]);
      prismaMock.users.findUnique.mockResolvedValue(makeRecipient() as any);
      prismaMock.practices.findMany.mockResolvedValue([]);

      await capturedProcessor!(makeJob());

      const callArg = (generateWeeklyDigestHtml as jest.Mock).mock.calls[0][0];
      expect(callArg.stats.connectRequests).toBe(2);
    });

    it('未出現的類型 stats 值為 0', async () => {
      const { generateWeeklyDigestHtml } = require('@/services/email/notification-weekly-template');

      prismaMock.notification_events.findMany.mockResolvedValue([
        makeWeeklyEvent('Reaction'),
      ] as any);
      prismaMock.notification_preferences.findMany.mockResolvedValue([]);
      prismaMock.users.findUnique.mockResolvedValue(makeRecipient() as any);
      prismaMock.practices.findMany.mockResolvedValue([]);

      await capturedProcessor!(makeJob());

      const callArg = (generateWeeklyDigestHtml as jest.Mock).mock.calls[0][0];
      expect(callArg.stats.comments).toBe(0);
      expect(callArg.stats.newFollowers).toBe(0);
      expect(callArg.stats.connectRequests).toBe(0);
    });
  });

  // --------------------------------------------------------------------------
  // 偏好設定過濾
  // --------------------------------------------------------------------------

  describe('偏好設定過濾', () => {
    it('disabled 類型不計入 allowedStats，全 disabled → 不發送', async () => {
      prismaMock.notification_events.findMany.mockResolvedValue([
        makeWeeklyEvent('Reaction'),
      ] as any);
      prismaMock.notification_preferences.findMany.mockResolvedValue([
        { notification_type: 'Reaction', channel: 'N01', is_enabled: false } as any,
      ]);
      prismaMock.users.findUnique.mockResolvedValue(makeRecipient() as any);
      prismaMock.practices.findMany.mockResolvedValue([]);

      await capturedProcessor!(makeJob());

      expect(mockSendEmail).not.toHaveBeenCalled();
    });

    it('無偏好記錄時預設啟用，正常發送', async () => {
      prismaMock.notification_events.findMany.mockResolvedValue([
        makeWeeklyEvent('Comment'),
      ] as any);
      prismaMock.notification_preferences.findMany.mockResolvedValue([]);
      prismaMock.users.findUnique.mockResolvedValue(makeRecipient() as any);
      prismaMock.practices.findMany.mockResolvedValue([]);

      await capturedProcessor!(makeJob());

      expect(mockSendEmail).toHaveBeenCalled();
    });
  });

  // --------------------------------------------------------------------------
  // 無 email 地址
  // --------------------------------------------------------------------------

  describe('無 email 地址', () => {
    it('recipient 無 email 時跳過並 log warn', async () => {
      prismaMock.notification_events.findMany.mockResolvedValue([
        makeWeeklyEvent('Comment'),
      ] as any);
      prismaMock.notification_preferences.findMany.mockResolvedValue([]);
      prismaMock.users.findUnique.mockResolvedValue({
        nickname: 'NoEmail',
        contacts: { email: null },
      } as any);

      await capturedProcessor!(makeJob());

      expect(mockSendEmail).not.toHaveBeenCalled();
      expect(loggerService.warn).toHaveBeenCalledWith(
        expect.stringContaining('no email'),
        expect.anything(),
      );
    });
  });

  // --------------------------------------------------------------------------
  // 正常發送
  // --------------------------------------------------------------------------

  describe('正常發送', () => {
    it('以 recipient email 呼叫 sendEmail', async () => {
      prismaMock.notification_events.findMany.mockResolvedValue([
        makeWeeklyEvent('Comment'),
      ] as any);
      prismaMock.notification_preferences.findMany.mockResolvedValue([]);
      prismaMock.users.findUnique.mockResolvedValue(makeRecipient() as any);
      prismaMock.practices.findMany.mockResolvedValue([]);

      await capturedProcessor!(makeJob());

      expect(mockSendEmail).toHaveBeenCalledWith({
        to: 'alice@example.com',
        subject: expect.any(String),
        html: expect.any(String),
      });
    });

    it('用台北日曆日篩選打卡，時間戳記仍使用實際的台北週一零時', async () => {
      jest.useFakeTimers({ now: new Date('2026-11-29T12:00:00Z') });
      try {
        prismaMock.notification_events.findMany.mockResolvedValue([makeWeeklyEvent('Reaction')] as never);
        prismaMock.notification_preferences.findMany.mockResolvedValue([]);
        prismaMock.users.findUnique.mockResolvedValue(makeRecipient() as never);
        prismaMock.practices.findMany.mockResolvedValue([]);
        await capturedProcessor!(makeJob());
        const dates = { gte: new Date('2026-11-23'), lte: new Date('2026-11-29') };
        const times = { gte: new Date('2026-11-22T16:00:00Z'), lte: new Date('2026-11-29T15:59:59.999Z') };
        expect(prismaMock.practices.findMany).toHaveBeenCalledWith(expect.objectContaining({
          where: expect.objectContaining({ OR: expect.arrayContaining([
            { status: 'completed', updated_at: times },
            { status: 'active', practice_checkins: { some: { checkin_date: dates } } },
          ]) }),
          select: expect.objectContaining({ practice_checkins: expect.objectContaining({ where: { checkin_date: dates } }) }),
        }));
      } finally {
        jest.useRealTimers();
      }
    });

    it('weeklyData 包含 recipientName、weekStart、weekEnd', async () => {
      const { generateWeeklyDigestHtml } = require('@/services/email/notification-weekly-template');

      prismaMock.notification_events.findMany.mockResolvedValue([
        makeWeeklyEvent('Reaction'),
      ] as any);
      prismaMock.notification_preferences.findMany.mockResolvedValue([]);
      prismaMock.users.findUnique.mockResolvedValue(makeRecipient() as any);
      prismaMock.practices.findMany.mockResolvedValue([]);

      await capturedProcessor!(makeJob());

      const callArg = (generateWeeklyDigestHtml as jest.Mock).mock.calls[0][0];
      expect(callArg.recipientName).toBe('Alice');
      expect(typeof callArg.weekStart).toBe('string'); // 格式 M/D
      expect(typeof callArg.weekEnd).toBe('string');
    });

    it('practiceProgress 正確映射實踐打卡資料', async () => {
      const { generateWeeklyDigestHtml } = require('@/services/email/notification-weekly-template');

      prismaMock.notification_events.findMany.mockResolvedValue([
        makeWeeklyEvent('Reaction'),
      ] as any);
      prismaMock.notification_preferences.findMany.mockResolvedValue([]);
      prismaMock.users.findUnique.mockResolvedValue(makeRecipient() as any);
      // DB 查詢已在 where 條件中過濾（active 但本週無打卡的實踐不會被回傳）
      prismaMock.practices.findMany.mockResolvedValue([
        { title: '每日閱讀', status: 'active', practice_checkins: [{ id: 1 }, { id: 2 }, { id: 3 }] },
        { title: '英文學習', status: 'completed', practice_checkins: [] },
      ] as any);

      await capturedProcessor!(makeJob());

      const callArg = (generateWeeklyDigestHtml as jest.Mock).mock.calls[0][0];
      expect(callArg.practiceProgress).toHaveLength(2);
      expect(callArg.practiceProgress[0]).toEqual({
        title: '每日閱讀',
        checkInCount: 3,
        status: 'in_progress',
      });
      expect(callArg.practiceProgress[1]).toEqual({
        title: '英文學習',
        checkInCount: 0,
        status: 'completed',
      });
    });

    it('多位 recipient 各自收到週報', async () => {
      prismaMock.notification_events.findMany.mockResolvedValue([
        makeWeeklyEvent('Reaction', 2),
        makeWeeklyEvent('Comment', 3),
      ] as any);
      prismaMock.notification_preferences.findMany.mockResolvedValue([]);
      prismaMock.users.findUnique
        .mockResolvedValueOnce({ nickname: 'Alice', contacts: { email: 'alice@example.com' } } as any)
        .mockResolvedValueOnce({ nickname: 'Bob', contacts: { email: 'bob@example.com' } } as any);
      prismaMock.practices.findMany.mockResolvedValue([]);

      await capturedProcessor!(makeJob());

      expect(mockSendEmail).toHaveBeenCalledTimes(2);
    });
  });

  // --------------------------------------------------------------------------
  // 容錯
  // --------------------------------------------------------------------------

  describe('容錯', () => {
    it('單一 recipient 處理失敗後繼續處理其餘', async () => {
      prismaMock.notification_events.findMany.mockResolvedValue([
        makeWeeklyEvent('Reaction', 2),
        makeWeeklyEvent('Comment', 3),
      ] as any);
      prismaMock.notification_preferences.findMany.mockResolvedValue([]);
      prismaMock.users.findUnique
        .mockRejectedValueOnce(new Error('DB error'))
        .mockResolvedValueOnce({ nickname: 'Bob', contacts: { email: 'bob@example.com' } } as any);
      prismaMock.practices.findMany.mockResolvedValue([]);

      await expect(capturedProcessor!(makeJob())).resolves.toBeUndefined();

      expect(mockSendEmail).toHaveBeenCalledTimes(1);
      expect(loggerService.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to process recipient'),
        expect.anything(),
      );
    });
  });

  // --------------------------------------------------------------------------
  // 時間範圍
  // --------------------------------------------------------------------------

  describe('只走站內的類型', () => {
    it('帶領人訊息與邀請信箱不同提醒不納入週報查詢（daodao#619：信箱不同只發站內）', async () => {
      prismaMock.notification_events.findMany.mockResolvedValue([]);

      await capturedProcessor!(makeJob());

      const where = prismaMock.notification_events.findMany.mock.calls[0]?.[0]?.where;
      expect((where?.type as { notIn?: string[] } | undefined)?.notIn).toEqual(expect.arrayContaining(['CohortMessage', 'CohortInviteEmailMismatch']));
    });
  });

  describe('週時間範圍', () => {
    it('查詢 DB 時帶入 gte/lte，範圍約 7 天', async () => {
      prismaMock.notification_events.findMany.mockResolvedValue([]);

      await capturedProcessor!(makeJob());

      const callArg = (prismaMock.notification_events.findMany.mock.calls[0] as any)[0];
      const weekStart: Date = callArg.where.created_at.gte;
      const weekEnd: Date = callArg.where.created_at.lte;

      const rangeMs = weekEnd.getTime() - weekStart.getTime();
      // 週一 00:00 ~ 週日 23:59:59.999 ≈ 7 天
      expect(rangeMs).toBeGreaterThan(6 * 24 * 60 * 60 * 1000);
      expect(rangeMs).toBeLessThan(8 * 24 * 60 * 60 * 1000);
    });

    it('weekStart 是 UTC+8 週一 00:00（UTC 偏移 8 小時後 = 週一）', async () => {
      prismaMock.notification_events.findMany.mockResolvedValue([]);

      await capturedProcessor!(makeJob());

      const callArg = (prismaMock.notification_events.findMany.mock.calls[0] as any)[0];
      const weekStart: Date = callArg.where.created_at.gte;

      // UTC+8 週一 00:00 = UTC 週日 16:00 或週一 16:00
      // 將 weekStart 轉回 UTC+8 查看是週一 00:00
      const utc8 = new Date(weekStart.getTime() + 8 * 60 * 60 * 1000);
      expect(utc8.getUTCHours()).toBe(0);
      expect(utc8.getUTCMinutes()).toBe(0);
      // 週一 = 1
      expect(utc8.getUTCDay()).toBe(1);
    });
  });
});
