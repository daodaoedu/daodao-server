import { Router, type Request, type Response } from 'express';
import { authenticate } from '../middleware/auth';
import { asyncHandler, BadRequestError, ForbiddenError, NotFoundError, ServiceUnavailableError, UnauthorizedError } from '../middleware/error.middleware';
import { strictLimiter } from '../middleware/rate-limit.middleware';
import { prisma } from '../services/database/prisma.service';
import { getNotificationEmailQueue, MANUAL_NOTIFICATION_EMAIL_JOB } from '../queues/notification.queue';
import type { ManualNotificationEmailResult } from '../queues/notification-email.worker';
import { escapeHtml } from '../utils/sanitize';

const PATH = '/api/v1/notifications/dev-email';
const DEV_SERVER_ORIGIN = 'https://server-dev.daodao.so';
const JOB_WINDOW_MS = 5 * 60 * 1000;

/** 這個 HTML 頁面僅供 dev 測試者使用，避免額外修改前端。 */
function sendPage(res: Response, content: string): void {
  res.set('Cache-Control', 'no-store');
  res.type('html').send(`<!DOCTYPE html><html lang="zh-Hant"><meta charset="utf-8"><title>Dev 通知信測試</title><h1>Dev 通知信測試</h1>${content}</html>`);
}

/** 手動測試的登入身分就是唯一收件人。 */
function recipientId(req: Request): number {
  if (!req.user?.id || req.user.isTemp) throw new UnauthorizedError('需要正式帳號登入');
  return req.user.id;
}

/** 開放同源 POST 與本人 job 查詢；非 dev 環境不掛載。 */
export function createDevNotificationEmailRouter(): Router | null {
  if (process.env.APP_ENV !== 'dev') return null;

  const router = Router();

  router.get('/dev-email', authenticate, asyncHandler(async (req, res) => {
    const user = await prisma.users.findUnique({
      where: { id: recipientId(req) },
      select: { nickname: true, custom_id: true, contacts: { select: { email: true } } },
    });
    if (!user?.contacts?.email) throw new BadRequestError('帳號沒有可寄送的電子郵件');

    sendPage(res, `<p>收件帳號：${escapeHtml(user.nickname ?? '')}（${escapeHtml(user.custom_id ?? '')}）</p>
      <p>收件信箱：${escapeHtml(user.contacts.email)}</p>
      <p>使用真實通知事件，最多顯示 20 筆，沿用個人 Email 偏好和聊天室權限。</p>
      <form method="post" action="${PATH}">
        <button type="submit" name="lookbackHours" value="24">寄送最近 24 小時的通知摘要給我</button>
        <button type="submit" name="lookbackHours" value="2160">寄送最近 90 天的通知摘要給我</button>
      </form>`);
  }));

  router.post('/dev-email', authenticate, strictLimiter, asyncHandler(async (req, res) => {
    const userId = recipientId(req);
    if (req.get('origin') !== DEV_SERVER_ORIGIN) throw new ForbiddenError('僅允許 dev 後端同源表單寄送');

    const lookbackHours = req.body?.lookbackHours === '24' ? 24 : req.body?.lookbackHours === '2160' ? 2160 : undefined;
    if (lookbackHours === undefined || Object.keys(req.body).length !== 1) throw new BadRequestError('無效的寄送範圍');
    const queue = getNotificationEmailQueue();
    if (!queue) throw new ServiceUnavailableError('通知信佇列未啟動');

    const jobId = `dev-notification-email-${userId}-${lookbackHours}-${Math.floor(Date.now() / JOB_WINDOW_MS)}`;
    await queue.add(MANUAL_NOTIFICATION_EMAIL_JOB, { recipientId: userId, lookbackHours }, { jobId, attempts: 1 });
    res.redirect(303, `${PATH}/${jobId}`);
  }));

  router.get('/dev-email/:jobId', authenticate, asyncHandler(async (req, res) => {
    const userId = recipientId(req);
    const jobId = String(req.params.jobId);
    const queue = getNotificationEmailQueue();
    if (!queue) throw new ServiceUnavailableError('通知信佇列未啟動');
    const job = await queue.getJob(jobId);
    if (!job || job.name !== MANUAL_NOTIFICATION_EMAIL_JOB || job.data.recipientId !== userId) throw new NotFoundError('找不到寄送工作');

    const state = await job.getState();
    const result = job.returnvalue as ManualNotificationEmailResult | undefined;
    const message = state === 'completed' && result?.sent
      ? `<p>已寄送：${escapeHtml(result.subject ?? '')}（${result.eventCount} 筆通知）</p>`
      : state === 'completed' ? '<p>沒有符合寄送條件的通知。</p>'
        : state === 'failed' ? '<p>寄送失敗。</p>' : '<p>寄送處理中。</p>';
    sendPage(res, `${message}<p><a href="${PATH}/${escapeHtml(jobId)}">重新整理寄送狀態</a> · <a href="${PATH}">返回</a></p>`);
  }));

  return router;
}
