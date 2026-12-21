/**
 * Notification Email Worker Unit Tests
 *
 * 涵蓋範圍：
 * - 時間窗口：查詢 P1+P2 事件
 * - 空批次：無事件時直接回傳
 * - 偏好設定：disabled 類型過濾
 * - 未設定偏好 = 預設啟用
 * - 全部類型 disabled → 跳過此 recipient
 * - 無 email 地址 → 跳過
 * - P1/P2 正確分組
 * - emailService.sendEmail 以正確參數呼叫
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
  NOTIFICATION_EMAIL_QUEUE_NAME: 'notification-email',
  MANUAL_NOTIFICATION_EMAIL_JOB: 'notification-email-manual',
  MANUAL_NOTIFICATION_LOOKBACK_HOURS: [24, 2160],
  isManualNotificationEmailEnabled: jest.fn().mockReturnValue(true),
}));

const mockSendEmail = jest.fn().mockResolvedValue({ success: true });

jest.mock('@/services/email/email.service', () => ({
  emailService: { sendEmail: mockSendEmail },
}));

jest.mock('@/services/email/notification-digest-template', () => ({
  generateNotificationDigestSubject: jest.fn().mockReturnValue('你有新通知'),
  generateNotificationDigestHtml: jest.fn().mockReturnValue('<html>digest</html>'),
}));

jest.mock('@/services/chat-notification-access.service', () => ({
  chatNotificationAccessService: {
    dropInaccessibleChatNotifications: jest.fn((_recipientId: number, rows: unknown[]) => Promise.resolve(rows)),
  },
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

import { createNotificationEmailWorker } from '@/queues/notification-email.worker';
import { loggerService } from '@/services/logging/logger.service';

// ============================================================================
// Helpers
// ============================================================================

const makeJob = (id = 'job-1') => ({ id });

const makeEvent = (overrides: Record<string, unknown> = {}) => ({
  id: Math.floor(Math.random() * 10000),
  type: 'Comment',
  actor_id: 1,
  recipient_id: 2,
  entity_type: 'practice',
  entity_id: 10,
  priority: 'P1',
  payload: null,
  created_at: new Date(),
  processed_at: null,
  ...overrides,
});

const makeRecipient = (overrides: Record<string, unknown> = {}) => ({
  nickname: 'Alice',
  contacts: { email: 'alice@example.com' },
  ...overrides,
});

// ============================================================================
// Setup
// ============================================================================

describe('NotificationEmailWorker — processNotificationEmailJob', () => {
  beforeAll(() => {
    createNotificationEmailWorker();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  // --------------------------------------------------------------------------
  // 空批次
  // --------------------------------------------------------------------------

  describe('空批次', () => {
    it('時間窗口內無事件時不發送 email', async () => {
      prismaMock.notification_events.findMany.mockResolvedValue([]);

      await capturedProcessor!(makeJob());

      expect(mockSendEmail).not.toHaveBeenCalled();
    });

    it('空批次時 log info 跳過', async () => {
      prismaMock.notification_events.findMany.mockResolvedValue([]);

      await capturedProcessor!(makeJob());

      expect(loggerService.info).toHaveBeenCalledWith(
        expect.stringContaining('No events in window'),
        expect.anything(),
      );
    });
  });

  // --------------------------------------------------------------------------
  // 偏好設定過濾
  // --------------------------------------------------------------------------

  describe('偏好設定過濾', () => {
    it('DB 中 is_enabled=false 的類型不發送 email', async () => {
      prismaMock.notification_events.findMany.mockResolvedValue([
        makeEvent({ type: 'Reaction', recipient_id: 2 }),
      ] as any);
      prismaMock.notification_preferences.findMany.mockResolvedValue([
        { notification_type: 'Reaction', channel: 'N01', is_enabled: false } as any,
      ]);
      prismaMock.users.findUnique.mockResolvedValue(makeRecipient() as any);
      prismaMock.users.findMany.mockResolvedValue([]);

      await capturedProcessor!(makeJob());

      expect(mockSendEmail).not.toHaveBeenCalled();
      expect(loggerService.debug).toHaveBeenCalledWith(
        expect.stringContaining('All event types disabled'),
        expect.anything(),
      );
    });

    it('DB 無偏好設定記錄時預設啟用（undefined → true）', async () => {
      prismaMock.notification_events.findMany.mockResolvedValue([
        makeEvent({ type: 'Comment', recipient_id: 2 }),
      ] as any);
      prismaMock.notification_preferences.findMany.mockResolvedValue([]); // 無記錄
      prismaMock.users.findUnique.mockResolvedValue(makeRecipient() as any);
      prismaMock.users.findMany.mockResolvedValue([]);

      await capturedProcessor!(makeJob());

      expect(mockSendEmail).toHaveBeenCalled();
    });

    it('部分類型 disabled，只送允許的事件', async () => {
      prismaMock.notification_events.findMany.mockResolvedValue([
        makeEvent({ id: 1, type: 'Comment',  recipient_id: 2, priority: 'P1' }),
        makeEvent({ id: 2, type: 'Reaction', recipient_id: 2, priority: 'P2' }),
      ] as any);
      prismaMock.notification_preferences.findMany.mockResolvedValue([
        { notification_type: 'Reaction', channel: 'N01', is_enabled: false } as any,
      ]);
      prismaMock.users.findUnique.mockResolvedValue(makeRecipient() as any);
      prismaMock.users.findMany.mockResolvedValue([]);

      await capturedProcessor!(makeJob());

      // 仍然發送（Comment 類型啟用）
      expect(mockSendEmail).toHaveBeenCalled();
    });
  });

  // --------------------------------------------------------------------------
  // 無 email 地址
  // --------------------------------------------------------------------------

  describe('無 email 地址', () => {
    it('recipient 無 email 時跳過並 log warn', async () => {
      prismaMock.notification_events.findMany.mockResolvedValue([
        makeEvent({ recipient_id: 2 }),
      ] as any);
      prismaMock.notification_preferences.findMany.mockResolvedValue([]);
      prismaMock.users.findUnique.mockResolvedValue({
        nickname: 'Bob',
        contacts: { email: null },
      } as any);
      prismaMock.users.findMany.mockResolvedValue([]);

      await capturedProcessor!(makeJob());

      expect(mockSendEmail).not.toHaveBeenCalled();
      expect(loggerService.warn).toHaveBeenCalledWith(
        expect.stringContaining('no email'),
        expect.anything(),
      );
    });

    it('contacts 為 null 時跳過', async () => {
      prismaMock.notification_events.findMany.mockResolvedValue([
        makeEvent({ recipient_id: 2 }),
      ] as any);
      prismaMock.notification_preferences.findMany.mockResolvedValue([]);
      prismaMock.users.findUnique.mockResolvedValue({
        nickname: 'Bob',
        contacts: null,
      } as any);
      prismaMock.users.findMany.mockResolvedValue([]);

      await capturedProcessor!(makeJob());

      expect(mockSendEmail).not.toHaveBeenCalled();
    });
  });

  // --------------------------------------------------------------------------
  // 正常發送
  // --------------------------------------------------------------------------

  describe('正常發送', () => {
    it('按真實事件類型各寄一封，群組一般訊息與提及使用不同主旨', async () => {
      const template = jest.requireMock('@/services/email/notification-digest-template');
      const actual = jest.requireActual<typeof import('@/services/email/notification-digest-template')>('@/services/email/notification-digest-template');
      for (let i = 0; i < 3; i++) {
        template.generateNotificationDigestSubject.mockImplementationOnce(actual.generateNotificationDigestSubject);
        template.generateNotificationDigestHtml.mockImplementationOnce(actual.generateNotificationDigestHtml);
      }
      const job = { ...makeJob(), name: 'notification-email-manual', data: { recipientId: 2, lookbackHours: 2160, mode: 'separate' } };
      prismaMock.notification_events.findMany.mockResolvedValue([
        makeEvent({ type: 'PracticeCreated', payload: { actorName: 'Bob', practice_title: '實踐 A' } }),
        makeEvent({ type: 'PracticeCreated', payload: { actorName: 'Bob', practice_title: '實踐 B' } }),
        makeEvent({ type: 'ChatMessage', payload: { actorName: 'Bob', chatNotificationKind: 'general' } }),
        makeEvent({ type: 'ChatMessage', payload: { actorName: 'Bob', chatNotificationKind: 'mention' } }),
        makeEvent({ recipient_id: 3, type: 'Comment', payload: { actorName: 'OTHER PRIVATE EVENT' } }),
      ] as any);
      prismaMock.notification_preferences.findMany.mockResolvedValue([]);
      prismaMock.users.findUnique.mockResolvedValue(makeRecipient() as any);

      await expect(capturedProcessor!(job)).resolves.toMatchObject({ sent: true, eventCount: 4, deliveries: expect.arrayContaining([expect.objectContaining({ sent: true, sample: false })]) });
      expect(mockSendEmail).toHaveBeenCalledTimes(3);
      const emails = mockSendEmail.mock.calls.map(([email]) => email);
      expect(emails.map(email => email.subject)).toEqual(expect.arrayContaining([
        '【島島阿學】Alice，你關注的人建立了新的主題實踐',
        '【島島阿學】Alice，你的群組聊天室有新訊息',
        '【島島阿學】Alice，有人在群組聊天室提及了你',
      ]));
      expect(emails.every(email => email.to === 'alice@example.com' && !email.html.includes('OTHER PRIVATE EVENT') && !email.html.includes('DEV 測試資料'))).toBe(true);
    });

    it('所有通知類型逐封寄出，真實事件保留，缺少的類型明確標示測試資料', async () => {
      const template = jest.requireMock('@/services/email/notification-digest-template');
      const actual = jest.requireActual<typeof import('@/services/email/notification-digest-template')>('@/services/email/notification-digest-template');
      for (let i = 0; i < 20; i++) {
        template.generateNotificationDigestSubject.mockImplementationOnce(actual.generateNotificationDigestSubject);
        template.generateNotificationDigestHtml.mockImplementationOnce(actual.generateNotificationDigestHtml);
      }
      const job = { ...makeJob(), name: 'notification-email-manual', data: { recipientId: 2, lookbackHours: 2160, mode: 'all-types' } };
      prismaMock.notification_events.findMany.mockResolvedValue([
        makeEvent({ type: 'PracticeCreated', payload: { actorName: 'Bob', practice_title: '真正的實踐' } }),
        makeEvent({ type: 'Comment', recipient_id: 3, payload: { actorName: 'OTHER PRIVATE EVENT' } }),
      ] as any);
      prismaMock.notification_preferences.findMany.mockResolvedValue([]);
      prismaMock.users.findUnique.mockResolvedValue(makeRecipient() as any);

      await expect(capturedProcessor!(job)).resolves.toMatchObject({ sent: true, eventCount: 1 });
      const emails = mockSendEmail.mock.calls.map(([email]) => email);
      expect(emails).toHaveLength(20);
      expect(new Set(emails.map(email => email.subject)).size).toBe(20);
      expect(emails.filter(email => email.html.includes('DEV 測試資料'))).toHaveLength(19);
      expect(emails.find(email => email.subject.includes('建立了新的主題實踐'))?.html).toContain('真正的實踐');
      expect(emails.every(email => email.to === 'alice@example.com' && !email.html.includes('OTHER PRIVATE EVENT'))).toBe(true);
    });

    it('即使本人無真實通知，明確指定全類型測試仍可寄送全部範例並回報個別失敗', async () => {
      const job = { ...makeJob(), name: 'notification-email-manual', data: { recipientId: 2, lookbackHours: 2160, mode: 'all-types' } };
      prismaMock.notification_events.findMany.mockResolvedValue([]);
      prismaMock.notification_preferences.findMany.mockResolvedValue([]);
      prismaMock.users.findUnique.mockResolvedValue(makeRecipient() as any);
      mockSendEmail.mockResolvedValueOnce({ success: false, error: 'test delivery failure' });

      const result = await capturedProcessor!(job);
      expect(result).toMatchObject({ sent: true, eventCount: 0, deliveries: expect.arrayContaining([expect.objectContaining({ sent: false, sample: true })]) });
      expect(mockSendEmail).toHaveBeenCalledTimes(20);
      expect(mockSendEmail.mock.calls.every(([email]) => email.to === 'alice@example.com')).toBe(true);
    });

    it('手動寄送僅查詢和寄送指定 dev 收件者的實際通知', async () => {
      const job = { ...makeJob(), name: 'notification-email-manual', data: { recipientId: 2, lookbackHours: 2160 } };
      prismaMock.notification_events.findMany.mockResolvedValue([
        makeEvent({ recipient_id: 2, type: 'PracticeCreated', payload: { actorName: 'Bob' } }),
        makeEvent({ recipient_id: 3, type: 'Comment', payload: { actorName: 'Carol' } }),
      ] as any);
      prismaMock.notification_preferences.findMany.mockResolvedValue([]);
      prismaMock.users.findUnique.mockResolvedValue(makeRecipient() as any);

      await expect(capturedProcessor!(job)).resolves.toMatchObject({ sent: true, eventCount: 1 });

      expect(prismaMock.notification_events.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ recipient_id: 2 }),
        take: 20,
      }));
      expect(prismaMock.users.findUnique).toHaveBeenCalledTimes(1);
      expect(prismaMock.users.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 2 } }));
      expect(mockSendEmail).toHaveBeenCalledTimes(1);
    });

    it('非 dev 或無有效收件者的手動工作會拒絕且不查詢事件', async () => {
      const queue = jest.requireMock('@/queues/notification.queue');
      queue.isManualNotificationEmailEnabled.mockReturnValueOnce(false);
      const validJob = { ...makeJob(), name: 'notification-email-manual', data: { recipientId: 2, lookbackHours: 24 } };
      const invalidJob = { ...makeJob(), name: 'notification-email-manual', data: { lookbackHours: 24 } };
      await expect(capturedProcessor!(validJob)).rejects.toThrow('Invalid or disabled');
      await expect(capturedProcessor!(invalidJob)).rejects.toThrow('Invalid or disabled');
      expect(prismaMock.notification_events.findMany).not.toHaveBeenCalled();
      expect(mockSendEmail).not.toHaveBeenCalled();
    });

    it.each([
      ['Connect', 'P1', undefined, '你收到新的連結邀請', '想與你連結', '互動與群組訊息'],
      ['ConnectAccepted', 'P1', undefined, '你的連結邀請已被接受', '接受了你的連結邀請', '互動與群組訊息'],
      ['Comment', 'P1', undefined, '有人在你的內容留言', '在你的內容留言', '互動與群組訊息'],
      ['CommentReply', 'P1', undefined, '有人回覆了你的留言', '回覆了你的留言', '互動與群組訊息'],
      ['Mention', 'P1', undefined, '有人在內容中提及了你', '在內容中提及了你', '互動與群組訊息'],
      ['ChatMessage', 'P1', 'general', '你的群組聊天室有新訊息', '在群組聊天室傳送了新訊息', '互動與群組訊息'],
      ['ChatMessage', 'P1', 'mention', '有人在群組聊天室提及了你', '在群組聊天室提及了你', '互動與群組訊息'],
      ['BuddyRequest', 'P1', undefined, '你收到學習夥伴邀請', '想成為你的學習夥伴', '互動與群組訊息'],
      ['BuddyAccepted', 'P1', undefined, '你的學習夥伴邀請已被接受', '接受了你的夥伴邀請', '互動與群組訊息'],
      ['BuddyRequestFollower', 'P1', undefined, '你關注的人發出了學習夥伴邀請', '發出了學習夥伴邀請', '你關注的學習動態'],
      ['PartnerCheckinActivity', 'P1', undefined, '你的學習夥伴完成了打卡', '完成了一次打卡', '你的學習夥伴有動態'],
      ['PartnerUpdateActivity', 'P2', undefined, '你的學習夥伴更新了主題實踐', '更新了主題實踐', '你的學習夥伴有動態'],
      ['PracticeCreated', 'P1', undefined, '你關注的人建立了新的主題實踐', '建立了新的主題實踐', '你關注的學習動態'],
      ['PracticeCheckinActivity', 'P2', undefined, '你關注的主題實踐有新打卡', '完成了一次實踐打卡', '你關注的學習動態'],
      ['PracticeUpdateActivity', 'P2', undefined, '你關注的主題實踐有更新', '更新了主題實踐', '你關注的學習動態'],
      ['PracticeFinished', 'P2', undefined, '你關注的主題實踐已完成', '完成了主題實踐', '你關注的學習動態'],
      ['Reaction', 'P2', undefined, '有人對你的內容送出了共鳴', '對《閱讀》按了共鳴', '追蹤與共鳴'],
      ['UserFollowed', 'P2', undefined, '有人開始追蹤你', '開始追蹤你', '追蹤與共鳴'],
      ['PracticeFollowed', 'P2', undefined, '有人追蹤了你的主題實踐', '追蹤了你的主題實踐', '追蹤與共鳴'],
      ['RoadmapShipped', 'P2', undefined, '你支持的路線圖項目已完成', '將你支持的項目標記為已完成', '產品路線圖進度'],
    ])('%s（%s / %s）使用符合事件的主旨、內容及區塊', async (type, priority, chatNotificationKind, subject, label, section) => {
      const template = jest.requireMock('@/services/email/notification-digest-template');
      const actualTemplate = jest.requireActual<typeof import('@/services/email/notification-digest-template')>(
        '@/services/email/notification-digest-template',
      );
      template.generateNotificationDigestSubject.mockImplementationOnce(actualTemplate.generateNotificationDigestSubject);
      template.generateNotificationDigestHtml.mockImplementationOnce(actualTemplate.generateNotificationDigestHtml);
      prismaMock.notification_events.findMany.mockResolvedValue([
        makeEvent({ type, priority, payload: { actorName: 'Bob', practice_title: '閱讀', chatNotificationKind } }),
      ] as any);
      prismaMock.notification_preferences.findMany.mockResolvedValue([]);
      prismaMock.users.findUnique.mockResolvedValue(makeRecipient() as any);

      await capturedProcessor!(makeJob());

      expect(mockSendEmail).toHaveBeenCalledWith(expect.objectContaining({
        subject: `【島島阿學】Alice，${subject}`,
        html: expect.stringContaining(label),
      }));
      const html = mockSendEmail.mock.calls[0][0].html;
      expect(html).toContain(subject);
      expect(html).toContain(section);
      expect(html).toContain('Bob');
      for (const other of ['互動與群組訊息', '你關注的學習動態', '你的學習夥伴有動態', '追蹤與共鳴', '產品路線圖進度']) {
        if (section !== other) expect(html).not.toContain(other);
      }
      expect(html).not.toContain('有人與你互動');
      expect(html).not.toContain('你的學習旅程正在被人看見，去回應他們吧！');
    });

    it('混合摘要以通用主旨呈現，每個事件有符合內容的區塊', async () => {
      const template = jest.requireMock('@/services/email/notification-digest-template');
      const actualTemplate = jest.requireActual<typeof import('@/services/email/notification-digest-template')>(
        '@/services/email/notification-digest-template',
      );
      template.generateNotificationDigestSubject.mockImplementationOnce(actualTemplate.generateNotificationDigestSubject);
      template.generateNotificationDigestHtml.mockImplementationOnce(actualTemplate.generateNotificationDigestHtml);
      prismaMock.notification_events.findMany.mockResolvedValue([
        makeEvent({ type: 'ChatMessage', priority: 'P1', payload: { actorName: 'Bob', chatNotificationKind: 'general' } }),
        makeEvent({ type: 'PracticeFinished', priority: 'P2', payload: { actorName: 'Carol' } }),
        makeEvent({ type: 'UserFollowed', priority: 'P2', payload: { actorName: 'Dan' } }),
        makeEvent({ type: 'RoadmapShipped', priority: 'P2', payload: { actorName: 'Eve' } }),
      ] as any);
      prismaMock.notification_preferences.findMany.mockResolvedValue([]);
      prismaMock.users.findUnique.mockResolvedValue(makeRecipient() as any);

      await capturedProcessor!(makeJob());

      expect(mockSendEmail).toHaveBeenCalledWith(expect.objectContaining({ subject: '【島島阿學】Alice，你有 4 則新動態' }));
      const html = mockSendEmail.mock.calls[0][0].html;
      expect(html).toContain('在群組聊天室傳送了新訊息');
      expect(html).toContain('完成了主題實踐');
      expect(html).toContain('開始追蹤你');
      expect(html).toContain('將你支持的項目標記為已完成');
      expect(html).toContain('產品路線圖進度');
      expect(html).not.toContain('有人與你互動');
    });

    it('不同共鳴目標即使標題相同，也分別顯示實踐、打卡、留言及人物誌回答', async () => {
      const template = jest.requireMock('@/services/email/notification-digest-template');
      const actualTemplate = jest.requireActual<typeof import('@/services/email/notification-digest-template')>(
        '@/services/email/notification-digest-template',
      );
      template.generateNotificationDigestSubject.mockImplementationOnce(actualTemplate.generateNotificationDigestSubject);
      template.generateNotificationDigestHtml.mockImplementationOnce(actualTemplate.generateNotificationDigestHtml);
      prismaMock.notification_events.findMany.mockResolvedValue([
        makeEvent({ type: 'Reaction', priority: 'P2', entity_type: 'practice', payload: { actorName: 'Bob', practice_title: '閱讀' } }),
        makeEvent({ type: 'Reaction', priority: 'P2', entity_type: 'checkin', payload: { actorName: 'Bob', practice_title: '閱讀' } }),
        makeEvent({ type: 'Reaction', priority: 'P2', entity_type: 'comment', payload: { actorName: 'Bob', practice_title: '閱讀' } }),
        makeEvent({ type: 'Reaction', priority: 'P2', entity_type: 'persona_answer', payload: { actorName: 'Bob' } }),
      ] as any);
      prismaMock.notification_preferences.findMany.mockResolvedValue([]);
      prismaMock.users.findUnique.mockResolvedValue(makeRecipient() as any);

      await capturedProcessor!(makeJob());

      expect(mockSendEmail).toHaveBeenCalledWith(expect.objectContaining({ subject: '【島島阿學】Alice，有人對你的內容送出了共鳴' }));
      const html = mockSendEmail.mock.calls[0][0].html;
      expect(html).toContain('對《閱讀》按了共鳴');
      expect(html).toContain('對你在《閱讀》的打卡按了共鳴');
      expect(html).toContain('對你在《閱讀》的留言按了共鳴');
      expect(html).toContain('對你的人物誌回答按了共鳴');
    });

    it('以正確的 to/subject/html 呼叫 sendEmail', async () => {
      prismaMock.notification_events.findMany.mockResolvedValue([
        makeEvent({ recipient_id: 2 }),
      ] as any);
      prismaMock.notification_preferences.findMany.mockResolvedValue([]);
      prismaMock.users.findUnique.mockResolvedValue(makeRecipient() as any);
      prismaMock.users.findMany.mockResolvedValue([]);

      await capturedProcessor!(makeJob());

      expect(mockSendEmail).toHaveBeenCalledWith({
        to: 'alice@example.com',
        subject: expect.any(String),
        html: expect.any(String),
      });
    });

    it('多位 recipient 各自收到 email', async () => {
      prismaMock.notification_events.findMany.mockResolvedValue([
        makeEvent({ recipient_id: 2, type: 'Comment' }),
        makeEvent({ recipient_id: 3, type: 'Reaction' }),
      ] as any);
      prismaMock.notification_preferences.findMany.mockResolvedValue([]);
      prismaMock.users.findUnique
        .mockResolvedValueOnce({ nickname: 'Alice', contacts: { email: 'alice@example.com' } } as any)
        .mockResolvedValueOnce({ nickname: 'Bob', contacts: { email: 'bob@example.com' } } as any);
      prismaMock.users.findMany.mockResolvedValue([]);

      await capturedProcessor!(makeJob());

      expect(mockSendEmail).toHaveBeenCalledTimes(2);
    });
  });

  // --------------------------------------------------------------------------
  // 容錯：單一 recipient 失敗
  // --------------------------------------------------------------------------

  describe('容錯', () => {
    it('單一 recipient 發送失敗後繼續處理其他 recipient', async () => {
      prismaMock.notification_events.findMany.mockResolvedValue([
        makeEvent({ recipient_id: 2, type: 'Comment' }),
        makeEvent({ recipient_id: 3, type: 'Reaction' }),
      ] as any);
      prismaMock.notification_preferences.findMany.mockResolvedValue([]);
      // recipient 2 的偏好查詢成功，但 findUnique 查詢失敗
      prismaMock.users.findUnique
        .mockRejectedValueOnce(new Error('DB error'))
        .mockResolvedValueOnce({ nickname: 'Bob', contacts: { email: 'bob@example.com' } } as any);
      prismaMock.users.findMany.mockResolvedValue([]);

      await expect(capturedProcessor!(makeJob())).resolves.toBeUndefined();

      expect(mockSendEmail).toHaveBeenCalledTimes(1);
      expect(loggerService.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to process recipient'),
        expect.anything(),
      );
    });
  });

  // --------------------------------------------------------------------------
  // 查詢時間窗口
  // --------------------------------------------------------------------------

  describe('時間窗口', () => {
    it('查詢 DB 時帶入 gte/lt 條件（4 小時範圍）', async () => {
      prismaMock.notification_events.findMany.mockResolvedValue([]);

      const before = Date.now();
      await capturedProcessor!(makeJob());
      const after = Date.now();

      const callArg = (prismaMock.notification_events.findMany.mock.calls[0] as any)[0];
      const batchStart: Date = callArg.where.created_at.gte;
      const batchEnd: Date = callArg.where.created_at.lt;

      const windowMs = batchEnd.getTime() - batchStart.getTime();
      const isMorningBatch = new Date().getUTCHours() === 0;
      const expectedMs = isMorningBatch ? 12 * 60 * 60 * 1000 : 4 * 60 * 60 * 1000;
      expect(windowMs).toBeCloseTo(expectedMs, -3);

      expect(batchEnd.getTime()).toBeGreaterThanOrEqual(before);
      expect(batchEnd.getTime()).toBeLessThanOrEqual(after + 100);
    });
  });
});
