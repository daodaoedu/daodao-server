import { randomInt, randomUUID } from 'crypto';
import { prisma } from '@/services/database/prisma.service';
import type { ManualNotificationEmailResult } from '@/queues/notification-email.worker';

const mockSendEmail = jest.fn().mockResolvedValue({ success: true });
let capturedProcessor: (job: unknown) => Promise<ManualNotificationEmailResult>;

jest.mock('@/services/email/email.service', () => ({ emailService: { sendEmail: mockSendEmail } }));
jest.mock('@/services/email/email-log.service', () => ({
  hasEmailBeenSent: jest.fn().mockResolvedValue(false),
  createEmailLog: jest.fn().mockResolvedValue({ id: 1, tracking_token: null }),
  updateEmailLogStatus: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@/services/notification-unsubscribe.service', () => ({
  generateUnsubscribeUrl: jest.fn().mockReturnValue('https://app-dev.daodao.so/unsubscribe'),
  generateSettingsUrl: jest.fn().mockReturnValue('https://app-dev.daodao.so/settings/notifications'),
}));
jest.mock('@/queues/connection', () => ({ getQueueConnection: jest.fn().mockReturnValue({}) }));
jest.mock('bullmq', () => ({
  Worker: jest.fn().mockImplementation((_name, processor) => {
    capturedProcessor = processor;
    return { on: jest.fn().mockReturnThis() };
  }),
}));

import { createNotificationEmailWorker } from '@/queues/notification-email.worker';

// CI provisions a disposable, schema-initialized PostgreSQL database.
// Do not run this against a shared dev or production database.
const database = new URL(process.env.DATABASE_URL ?? 'postgresql://localhost/invalid');
const localTestDatabase = ['localhost', '127.0.0.1'].includes(database.hostname) && database.pathname === '/daodao_test';
const describePostgres = (process.env.CI === 'true' || process.env.RUN_NOTIFICATION_POSTGRES === '1') && localTestDatabase
  ? describe : describe.skip;

describePostgres('manual notification email actual PostgreSQL recipient isolation', () => {
  const userIds: number[] = [];
  const contactIds: number[] = [];
  let roleId: number | undefined;
  const originalEnv = process.env.APP_ENV;

  afterAll(async () => {
    if (userIds.length) await prisma.users.deleteMany({ where: { id: { in: userIds } } });
    if (contactIds.length) await prisma.contacts.deleteMany({ where: { id: { in: contactIds } } });
    if (roleId !== undefined) await prisma.roles.delete({ where: { id: roleId } });
    if (originalEnv === undefined) delete process.env.APP_ENV;
    else process.env.APP_ENV = originalEnv;
    await prisma.$disconnect();
  });

  it('sends only the requested user’s real database event to their own email address', async () => {
    process.env.APP_ENV = 'dev';
    const suffix = randomUUID();
    const fixtureId = randomInt(1_000_000_000, 2_000_000_000);
    const role = await prisma.roles.create({ data: { id: fixtureId, name: `manual-email-${suffix}` } });
    roleId = role.id;
    const emails = [`recipient-${suffix}@example.invalid`, `outsider-${suffix}@example.invalid`];
    for (const [index, email] of emails.entries()) {
      const contact = await prisma.contacts.create({ data: { id: fixtureId + index, email } });
      contactIds.push(contact.id);
      const user = await prisma.users.create({ data: { id: fixtureId + index, mongo_id: `manual-email-${index}-${suffix}`, nickname: `Test ${index}`, role_id: role.id, contact_id: contact.id, tag_list: [] } });
      userIds.push(user.id);
    }
    const [recipientId, outsiderId] = userIds;
    const created_at = new Date(Date.now() - 1000);
    await prisma.notification_events.createMany({ data: [
      { id: fixtureId, recipient_id: recipientId, actor_id: outsiderId, type: 'PracticeCreated', priority: 'P1', entity_type: 'practice', entity_id: 1, payload: { actorName: 'Recipient actor', practice_title: 'OWN PRIVATE EVENT' }, created_at },
      { id: fixtureId + 1, recipient_id: outsiderId, actor_id: recipientId, type: 'Comment', priority: 'P1', entity_type: 'practice', entity_id: 2, payload: { actorName: 'Other actor', practice_title: 'OTHER PRIVATE EVENT' }, created_at },
    ] });

    createNotificationEmailWorker();
    const result = await capturedProcessor({ id: `manual-${suffix}`, name: 'notification-email-manual', timestamp: Date.now(), data: { recipientId, lookbackHours: 24 } });
    expect(result).toMatchObject({ sent: true, eventCount: 1, subject: expect.stringContaining('建立了新的主題實踐') });
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    expect(mockSendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: emails[0], html: expect.stringContaining('OWN PRIVATE EVENT') }));
    expect(mockSendEmail.mock.calls[0][0].html).not.toContain('OTHER PRIVATE EVENT');
  });
});
