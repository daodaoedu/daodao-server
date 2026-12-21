/**
 * Notification Email Batch Worker
 *
 * 每日 08:00 / 12:00 / 16:00 / 20:00 執行（每4小時一次），
 * 彙整上一個4小時週期內的 P1/P2 通知事件，
 * 並依 notification_preferences (N01 channel) 決定是否發送 email。
 */

import { Worker, Job } from 'bullmq';
import { getQueueConnection } from './connection';
import { loggerService } from '../services/logging/logger.service';
import { prisma } from '../services/database/prisma.service';
import {
  NOTIFICATION_EMAIL_QUEUE_NAME,
  MANUAL_NOTIFICATION_EMAIL_JOB,
  MANUAL_NOTIFICATION_LOOKBACK_HOURS,
  isManualNotificationEmailEnabled,
  type ManualNotificationEmailJobData,
  type NotificationEmailJobData
} from './notification.queue';
import {
  generateNotificationDigestHtml,
  generateNotificationDigestSubject,
  type NotificationDigestData,
  type NotificationDigestP1Event,
} from '../services/email/notification-digest-template';
import {
  generateUnsubscribeUrl,
  generateSettingsUrl,
} from '../services/notification-unsubscribe.service';
import { emailService } from '../services/email/email.service';
import {
  createEmailLog,
  updateEmailLogStatus,
  hasEmailBeenSent,
} from '../services/email/email-log.service';
import { EMAIL_TYPES, EMAIL_STATUS } from '../types/email';
import { NOTIFICATION_TYPES } from '../constants/notification-type';
import { chatNotificationAccessService } from '../services/chat-notification-access.service';

// ─── 常數 ──────────────────────────────────────────────────────────────────────

/** 每批次涵蓋的時間範圍（4小時，以毫秒計） */
const BATCH_WINDOW_MS = 4 * 60 * 60 * 1000;

/**
 * 早班 (UTC+8 08:00 = UTC 00:00) 涵蓋的時間範圍：12 小時，
 * 用以補抓前一晚 20:00 (UTC+8) 到早上 08:00 (UTC+8) 之間的事件，
 * 否則 cron 班次間隔（20:00 → 隔天 08:00）超過 window 4 小時，會漏掉夜間事件。
 */
const MORNING_BATCH_WINDOW_MS = 12 * 60 * 60 * 1000;

/** notification_preferences 中代表 email 的 channel 值 */
const EMAIL_CHANNEL = 'N01';

/** 學習夥伴動態：最強問責感，獨立 section */
const PARTNER_EVENT_TYPES: Set<string> = new Set([
  NOTIFICATION_TYPES.PARTNER_CHECKIN_ACTIVITY,
  NOTIFICATION_TYPES.PARTNER_UPDATE_ACTIVITY,
]);

/** 直接互動：有人對你做了什麼，強調被看見 */
const INTERACTION_EVENT_TYPES: Set<string> = new Set([
  NOTIFICATION_TYPES.CONNECT,
  NOTIFICATION_TYPES.CONNECT_ACCEPTED,
  NOTIFICATION_TYPES.COMMENT,
  NOTIFICATION_TYPES.COMMENT_REPLY,
  NOTIFICATION_TYPES.MENTION,
  NOTIFICATION_TYPES.CHAT_MESSAGE,
  NOTIFICATION_TYPES.BUDDY_REQUEST,
  NOTIFICATION_TYPES.BUDDY_ACCEPTED,
]);

/** 關注的人的動態（allow-list，防止新型別誤落入此桶） */
const FOLLOW_ACTIVITY_EVENT_TYPES: Set<string> = new Set([
  NOTIFICATION_TYPES.BUDDY_REQUEST_FOLLOWER,
  NOTIFICATION_TYPES.PRACTICE_CREATED,
  NOTIFICATION_TYPES.PRACTICE_CHECKIN_ACTIVITY,
  NOTIFICATION_TYPES.PRACTICE_UPDATE_ACTIVITY,
  NOTIFICATION_TYPES.PRACTICE_FINISHED,
]);

/** 追蹤、共鳴及產品路線圖回饋 */
const FEEDBACK_EVENT_TYPES: Set<string> = new Set([
  NOTIFICATION_TYPES.REACTION,
  NOTIFICATION_TYPES.USER_FOLLOWED,
  NOTIFICATION_TYPES.PRACTICE_FOLLOWED,
  NOTIFICATION_TYPES.ROADMAP_SHIPPED,
]);

// ─── 批次處理邏輯 ──────────────────────────────────────────────────────────────

export interface ManualNotificationEmailResult {
  sent: boolean;
  eventCount: number;
  subject?: string;
}

async function processNotificationEmailJob(job: Job<NotificationEmailJobData>): Promise<void | ManualNotificationEmailResult> {
  loggerService.info('[email-worker] Batch started', { jobId: job.id });

  try {
    const isManual = Boolean(job.name && job.name === MANUAL_NOTIFICATION_EMAIL_JOB);
    let manual: ManualNotificationEmailJobData | undefined;
    if (isManual) {
      const { recipientId, lookbackHours } = job.data ?? {};
      if (!isManualNotificationEmailEnabled() || !Number.isSafeInteger(recipientId) || recipientId <= 0 ||
          !MANUAL_NOTIFICATION_LOOKBACK_HOURS.includes(lookbackHours)) {
        throw new Error('Invalid or disabled manual notification email job');
      }
      manual = { recipientId, lookbackHours };
    } else if (job.data?.recipientId !== undefined) {
      throw new Error('Recipient scope is only valid for a manual notification email job');
    }

    // 1. 計算本次批次的時間範圍
    //    - UTC 00:00（UTC+8 08:00）為早班，回看 12 小時補抓夜間 8 小時 gap
    //    - 其他班次維持 4 小時 window
    const now = new Date();
    const isMorningBatch = now.getUTCHours() === 0;
    const windowMs = manual ? manual.lookbackHours * 60 * 60 * 1000 : isMorningBatch ? MORNING_BATCH_WINDOW_MS : BATCH_WINDOW_MS;
    const batchEnd = now;
    const batchStart = new Date(now.getTime() - windowMs);

    loggerService.info('[email-worker] Time window', {
      jobId: job.id,
      batchStart: batchStart.toISOString(),
      batchEnd: batchEnd.toISOString(),
      windowHours: windowMs / 3600000,
      isMorningBatch,
    });

    // 2. 查詢該時間範圍內的 P1+P2 事件
    //    wish.linked 由 wishpoolNotificationService 獨立發信，不走 digest；reaction 已納入 digest P2 共鳴回饋
    const queriedEvents = await prisma.notification_events.findMany({
      where: {
        ...(manual ? { recipient_id: manual.recipientId } : {}),
        priority: { in: ['P1', 'P2'] },
        type: { notIn: [NOTIFICATION_TYPES.WISH_LINKED, NOTIFICATION_TYPES.COHORT_INVITATION, NOTIFICATION_TYPES.COHORT_JOINED, NOTIFICATION_TYPES.COHORT_INVITE_EMAIL_MISMATCH, NOTIFICATION_TYPES.COHORT_MEMBER_REMOVED, NOTIFICATION_TYPES.COHORT_WEEKLY_DIGEST, NOTIFICATION_TYPES.COHORT_MESSAGE] },
        created_at: {
          gte: batchStart,
          lt: batchEnd
        }
      },
      orderBy: { created_at: manual ? 'desc' : 'asc' },
      ...(manual ? { take: 20 } : {})
    });
    const manualRecipientId = manual?.recipientId;
    const events = manualRecipientId !== undefined
      ? queriedEvents.filter(event => event.recipient_id === manualRecipientId).reverse()
      : queriedEvents;

    if (events.length === 0) {
      loggerService.info('[email-worker] No events in window, skipping', { jobId: job.id });
      return manual ? { sent: false, eventCount: 0 } : undefined;
    }

    // 3. 按 recipient_id 分組
    const byRecipient = new Map<number, typeof events>();
    for (const event of events) {
      const list = byRecipient.get(event.recipient_id) ?? [];
      list.push(event);
      byRecipient.set(event.recipient_id, list);
    }

    loggerService.info('[email-worker] Processing recipients', {
      jobId: job.id,
      eventCount: events.length,
      recipientCount: byRecipient.size
    });

    // 4. 預先批次查詢所有 payload 中缺少 actorName 的 actor 暱稱（避免在 per-recipient 迴圈內重複查詢）
    const globalMissingActorIds = new Set<number>();
    for (const e of events) {
      const payload = e.payload as Record<string, unknown> | null;
      if (!payload?.actorName) {
        globalMissingActorIds.add(e.actor_id);
      }
    }

    const actorNameMap = new Map<number, string>();
    if (globalMissingActorIds.size > 0) {
      const actors = await prisma.users.findMany({
        where: { id: { in: [...globalMissingActorIds] } },
        select: { id: true, nickname: true },
      });
      for (const actor of actors) {
        if (actor.nickname) {
          actorNameMap.set(actor.id, actor.nickname);
        }
      }
    }

    /**
     * 解析 actor 名稱：優先使用 payload 中的 actorName，
     * 其次從資料庫查詢結果取得，最後才用 "用戶 {id}" 作為 fallback。
     */
    const resolveActorName = (payload: Record<string, unknown> | null, actorId: number): string => {
      if (payload?.actorName) return String(payload.actorName);
      return actorNameMap.get(actorId) ?? `用戶 ${actorId}`;
    };

    // 5. 對每位 recipient 處理
    for (const [recipientId, recipientEvents] of byRecipient) {
      try {
        // 5a. 查詢該 recipient 所有相關事件類型的 email 偏好設定（N01 channel）
        const eventTypes = [...new Set(recipientEvents.map((e) => e.type))];

        // Historical digest opt-outs already have a Comment preference.
        if (eventTypes.includes(NOTIFICATION_TYPES.CHAT_MESSAGE) && !eventTypes.includes(NOTIFICATION_TYPES.COMMENT)) {
          eventTypes.push(NOTIFICATION_TYPES.COMMENT);
        }
        const preferences = await prisma.notification_preferences.findMany({
          where: {
            user_id: recipientId,
            channel: EMAIL_CHANNEL,
            notification_type: { in: eventTypes }
          }
        });

        // 建立 type -> is_enabled 的快速查詢 Map
        const prefMap = new Map<string, boolean>();
        for (const pref of preferences) {
          prefMap.set(pref.notification_type, pref.is_enabled ?? true);
        }

        // 5b. 過濾出使用者允許接收 email 的事件
        // 若 notification_preferences 中沒有記錄，預設 is_enabled = true
        const preferredEvents = recipientEvents.filter((e) => {
          const enabled = prefMap.get(e.type) ?? (e.type === NOTIFICATION_TYPES.CHAT_MESSAGE
            ? prefMap.get(NOTIFICATION_TYPES.COMMENT)
            : undefined);
          return enabled !== false; // undefined（未設定）視為 true
        });
        // 聊天室通知送達前再確認收件人仍在聊天室內（建立事件後才被移除／退出者不寄）
        const allowedEvents = await chatNotificationAccessService.dropInaccessibleChatNotifications(
          recipientId,
          preferredEvents,
          NOTIFICATION_TYPES.CHAT_MESSAGE
        );

        if (allowedEvents.length === 0) {
          loggerService.debug('[email-worker] All event types disabled for user', { recipientId });
          continue;
        }

        // 5c. 依社交學習價值分類事件
        const partnerEvents     = allowedEvents.filter((e) => PARTNER_EVENT_TYPES.has(e.type));
        const interactionEvents = allowedEvents.filter((e) => INTERACTION_EVENT_TYPES.has(e.type));
        const activityEvents    = allowedEvents.filter((e) => FOLLOW_ACTIVITY_EVENT_TYPES.has(e.type));
        const feedbackEvents    = allowedEvents.filter((e) => FEEDBACK_EVENT_TYPES.has(e.type));
        if (partnerEvents.length + interactionEvents.length + activityEvents.length + feedbackEvents.length === 0) {
          continue;
        }

        // 5d. 查詢 recipient 的暱稱與 email（email 位於關聯的 contacts 表）
        const recipient = await prisma.users.findUnique({
          where: { id: recipientId },
          select: {
            nickname: true,
            contacts: { select: { email: true } },
          },
        });
        const recipientName = recipient?.nickname ?? `用戶 ${recipientId}`;
        const recipientEmail = recipient?.contacts?.email ?? null;

        if (!recipientEmail) {
          loggerService.warn('[email-worker] Recipient has no email, skipping', { recipientId });
          continue;
        }

        // 5e. 組裝 NotificationDigestData 並產生 HTML
        const mapDigestEvent = (e: typeof allowedEvents[number]): NotificationDigestP1Event => {
          const payload = e.payload as Record<string, unknown> | null;
          if (e.type === NOTIFICATION_TYPES.CHAT_MESSAGE) {
            return {
              type: e.type,
              actorName: resolveActorName(payload, e.actor_id),
              entityTitle: typeof payload?.chatRoomName === 'string' ? payload.chatRoomName : undefined,
              chatNotificationKind: payload?.chatNotificationKind === 'mention' ? 'mention' : 'general',
              url: String(payload?.url),
            };
          }
          return {
            type:           e.type,
            actorName:      resolveActorName(payload, e.actor_id),
            entityTitle:    payload?.entityTitle ? String(payload.entityTitle) : payload?.practice_title ? String(payload.practice_title) : undefined,
            content:        payload?.content ? String(payload.content) : undefined,
            connectMessage: payload?.intent     ? String(payload.intent)     : payload?.message ? String(payload.message) : undefined,
            url:            String(payload?.url ?? process.env.FRONTEND_URL ?? 'https://app.daodao.so'),
          };
        };

        // 聚合 reaction 事件：同一 entity 的多筆 reaction 合為一筆，顯示首位 actor 名稱與總數
        const reactionEvents = feedbackEvents.filter((e) => e.type === NOTIFICATION_TYPES.REACTION);
        const otherFeedbackEvents = feedbackEvents.filter((e) => e.type !== NOTIFICATION_TYPES.REACTION);

        type ReactionGroup = { actors: Map<number, string>; entityType: string; entityTitle: string; url: string };
        const reactionByEntity = new Map<string, ReactionGroup>();
        for (const e of reactionEvents) {
          const payload     = e.payload as Record<string, unknown> | null;
          const entityTitle = payload?.entityTitle ? String(payload.entityTitle) : payload?.practice_title ? String(payload.practice_title) : '';
          const key         = `${e.entity_type}:${e.entity_id}`;
          const group       = reactionByEntity.get(key) ?? {
            actors: new Map<number, string>(),
            entityType: e.entity_type,
            entityTitle,
            url: String(payload?.url ?? process.env.FRONTEND_URL ?? 'https://app.daodao.so'),
          };
          group.actors.set(e.actor_id, resolveActorName(payload, e.actor_id));
          reactionByEntity.set(key, group);
        }

        const digestData: NotificationDigestData = {
          recipientName,
          partnerEvents:     partnerEvents.map(mapDigestEvent),
          interactionEvents: interactionEvents.map(mapDigestEvent),
          activityEvents:    activityEvents.map(mapDigestEvent),
          p2Events: [
            ...[...reactionByEntity.values()].map((g) => ({
              type:        NOTIFICATION_TYPES.REACTION,
              actorName:   [...g.actors.values()][0],
              count:       g.actors.size,
              entityType:  g.entityType,
              entityTitle: g.entityTitle || undefined,
              url:         g.url,
            })),
            ...otherFeedbackEvents.map((e) => {
              const payload = e.payload as Record<string, unknown> | null;
              return {
                type:        e.type,
                actorName:   resolveActorName(payload, e.actor_id),
                count:       typeof payload?.count === 'number' ? payload.count : 1,
                entityTitle: payload?.entityTitle ? String(payload.entityTitle) : payload?.practice_title ? String(payload.practice_title) : undefined,
                url:         payload?.url ? String(payload.url) : undefined,
              };
            }),
          ],
          unsubscribeUrl: generateUnsubscribeUrl(recipientId, 'digest'),
          settingsUrl:    generateSettingsUrl(),
          homeUrl:        process.env.FRONTEND_URL ?? 'https://app.daodao.so',
        };

        const subject = generateNotificationDigestSubject(digestData);
        const html = generateNotificationDigestHtml(digestData);

        // 防重複：BullMQ retry 保護，使用 job.timestamp 而非 batchStart，
        // 避免跨批次抑制（下一個 batch job 有不同的 timestamp，不受前一批影響）
        const alreadySent = await hasEmailBeenSent({
          userId: recipientId,
          emailType: EMAIL_TYPES.NOTIFICATION_DIGEST,
          since: new Date(job.timestamp),
        });
        if (alreadySent) {
          loggerService.info('[email-worker] Digest already sent this batch, skipping', { recipientId });
          if (manual) return { sent: true, eventCount: allowedEvents.length, subject };
          continue;
        }

        // 建立 pending log
        let logRecord: { id: number; tracking_token: string | null } | null = null;
        try {
          logRecord = await createEmailLog({
            userId: recipientId,
            emailType: EMAIL_TYPES.NOTIFICATION_DIGEST,
            subject,
            status: EMAIL_STATUS.PENDING,
          });
        } catch (logErr) {
          loggerService.error('[email-worker] Failed to create email log', {
            recipientId,
            error: logErr instanceof Error ? logErr.message : String(logErr),
          });
        }

        const result = await emailService.sendEmail({
          to: recipientEmail,
          subject,
          html,
          trackingToken: logRecord?.tracking_token ?? undefined,
        });

        try {
          if (logRecord) {
            await updateEmailLogStatus(logRecord.id, result.success ? EMAIL_STATUS.SENT : EMAIL_STATUS.FAILED);
          }
        } catch (logErr) {
          loggerService.error('[email-worker] Failed to update email log status', {
            recipientId,
            error: logErr instanceof Error ? logErr.message : String(logErr),
          });
        }

        if (result.success) {
          loggerService.info('[email-worker] Digest email sent', {
            recipientId,
            subject,
            p1Count: allowedEvents.filter(event => event.priority === 'P1').length,
            p2Count: allowedEvents.filter(event => event.priority === 'P2').length,
          });
          if (manual) return { sent: true, eventCount: allowedEvents.length, subject };
        } else {
          loggerService.error('[email-worker] Failed to send digest email', {
            recipientId,
            error: result.error,
          });
          if (manual) throw new Error('Manual notification email delivery failed');
        }

      } catch (err) {
        loggerService.error('[email-worker] Failed to process recipient', {
          recipientId,
          error: err instanceof Error ? err.message : String(err)
        });
        // 繼續處理下一位，不讓整批失敗
        if (manual) throw err;
      }
    }

    loggerService.info('[email-worker] Batch completed', {
      jobId: job.id,
      recipientCount: byRecipient.size
    });
    if (manual) return { sent: false, eventCount: 0 };

  } catch (error) {
    loggerService.error('[email-worker] Batch failed', {
      jobId: job.id,
      error: error instanceof Error ? error.message : String(error)
    });
    throw error;
  }
}

// ─── Worker 建立 ───────────────────────────────────────────────────────────────

export function createNotificationEmailWorker(): Worker<NotificationEmailJobData> {
  const connection = getQueueConnection();

  const worker = new Worker<NotificationEmailJobData>(
    NOTIFICATION_EMAIL_QUEUE_NAME,
    processNotificationEmailJob,
    {
      connection,
      concurrency: 1
    }
  );

  worker.on('completed', (job) => {
    loggerService.debug('[email-worker] Job completed', { jobId: job.id });
  });

  worker.on('failed', (job, error) => {
    loggerService.error('[email-worker] Job failed', {
      jobId: job?.id,
      error: error.message
    });
  });

  worker.on('error', (error) => {
    loggerService.error('[email-worker] Worker error', { error: error.message });
  });

  worker.on('stalled', (jobId) => {
    loggerService.warn('[email-worker] Job stalled', { jobId });
  });

  loggerService.info('[email-worker] Worker started');
  return worker;
}

export async function closeNotificationEmailWorker(worker: Worker): Promise<void> {
  await worker.close();
  loggerService.info('[email-worker] Worker closed');
}
