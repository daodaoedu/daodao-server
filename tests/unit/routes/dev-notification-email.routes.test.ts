import express, { type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';
import { prismaMock } from '@tests/utils/prisma-mock';
import { globalErrorHandler } from '@/middleware/error.middleware';
import { createDevNotificationEmailRouter } from '@/routes/dev-notification-email.routes';

const mockAdd = jest.fn();
const mockGetJob = jest.fn();
let mockUserId: number | undefined = 42;

jest.mock('@/services/database/prisma.service', () => ({ prisma: prismaMock }));
jest.mock('@/middleware/auth', () => ({
  authenticate: (req: Request, _res: Response, next: NextFunction) => {
    if (mockUserId !== undefined) req.user = { id: mockUserId };
    next();
  },
}));
jest.mock('@/middleware/rate-limit.middleware', () => ({
  strictLimiter: (_req: Request, _res: Response, next: NextFunction) => next(),
}));
jest.mock('@/queues/notification.queue', () => ({
  MANUAL_NOTIFICATION_EMAIL_JOB: 'notification-email-manual',
  getNotificationEmailQueue: () => ({ add: mockAdd, getJob: mockGetJob }),
}));

const path = '/api/v1/notifications/dev-email';
const origin = 'https://server-dev.daodao.so';

/** 建立只掛載 dev 測試工具的測試伺服器。 */
function createApp(): express.Express {
  const app = express();
  app.use(express.urlencoded({ extended: true }));
  const router = createDevNotificationEmailRouter();
  if (router) app.use('/api/v1/notifications', router);
  app.use(globalErrorHandler);
  return app;
}

describe('dev notification email self-service', () => {
  const originalEnv = process.env.APP_ENV;

  beforeEach(() => {
    process.env.APP_ENV = 'dev';
    mockUserId = 42;
    jest.clearAllMocks();
  });

  afterAll(() => {
    if (originalEnv === undefined) delete process.env.APP_ENV;
    else process.env.APP_ENV = originalEnv;
  });

  it('只將登入者指定為收件人，重複提交使用同一 job ID', async () => {
    const app = createApp();
    const first = await request(app).post(path).set('Origin', origin).type('form').send({ lookbackHours: '24' });
    const second = await request(app).post(path).set('Origin', origin).type('form').send({ lookbackHours: '24' });
    expect(first.status).toBe(303);
    expect(second.headers.location).toBe(first.headers.location);
    expect(mockAdd).toHaveBeenCalledWith('notification-email-manual', { recipientId: 42, lookbackHours: 24 }, expect.objectContaining({ attempts: 1 }));
  });

  it('表單只查詢登入帳號並顯示本人收件信箱', async () => {
    prismaMock.users.findUnique.mockResolvedValue({ nickname: 'Peggy test', custom_id: 'self-test', contacts: { email: 'self@example.invalid' } } as unknown as Awaited<ReturnType<typeof prismaMock.users.findUnique>>);
    const response = await request(createApp()).get(path);
    expect(response.status).toBe(200);
    expect(response.text).toContain('self@example.invalid');
    expect(prismaMock.users.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 42 } }));
  });

  it.each(['separate', 'all-types'])('逐類寄送模式 %s 只能由本人送出', async mode => {
    const app = createApp();
    const response = await request(app).post(path).set('Origin', origin).type('form').send({ lookbackHours: '2160', mode });
    expect(response.status).toBe(303);
    expect(mockAdd).toHaveBeenCalledWith('notification-email-manual', { recipientId: 42, lookbackHours: 2160, mode }, expect.objectContaining({ attempts: 1 }));
    const denied = await request(app).post(path).set('Origin', origin).type('form').send({ lookbackHours: '2160', mode, recipientId: '99' });
    expect(denied.status).toBe(400);
    expect(mockAdd).toHaveBeenCalledTimes(1);
  });

  it('拒絕指定其他收件人或跨站寄送', async () => {
    const app = createApp();
    expect((await request(app).post(path).set('Origin', origin).type('form').send({ lookbackHours: '24', recipientId: '99' })).status).toBe(400);
    expect((await request(app).post(path).set('Origin', 'https://other.example').type('form').send({ lookbackHours: '24' })).status).toBe(403);
    expect(mockAdd).not.toHaveBeenCalled();
  });

  it('未登入不能寄信，且非 dev 環境不掛載', async () => {
    mockUserId = undefined;
    expect((await request(createApp()).post(path).set('Origin', origin).type('form').send({ lookbackHours: '24' })).status).toBe(401);
    process.env.APP_ENV = 'production';
    expect((await request(createApp()).post(path).set('Origin', origin).type('form').send({ lookbackHours: '24' })).status).toBe(404);
    expect(mockAdd).not.toHaveBeenCalled();
  });

  it('寄送狀態只有原收件人能查詢', async () => {
    mockGetJob.mockResolvedValue({ name: 'notification-email-manual', data: { recipientId: 99 }, returnvalue: { sent: true, subject: 'OTHER PRIVATE EVENT', eventCount: 1 } });
    const denied = await request(createApp()).get(`${path}/job-1`);
    expect(denied.status).toBe(404);
    expect(denied.text).not.toContain('OTHER PRIVATE EVENT');
    mockUserId = undefined;
    const unauthenticated = await request(createApp()).get(`${path}/job-1`);
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.text).not.toContain('OTHER PRIVATE EVENT');
    mockUserId = 42;
    mockGetJob.mockResolvedValue({ name: 'notification-email-manual', data: { recipientId: 42 }, getState: jest.fn().mockResolvedValue('completed'), returnvalue: { sent: true, subject: '你有新通知', eventCount: 1 } });
    const result = await request(createApp()).get(`${path}/job-1`);
    expect(result.status).toBe(200);
    expect(result.text).toContain('已寄送：你有新通知');
  });
});
