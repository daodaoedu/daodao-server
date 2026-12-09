/**
 * Temp User Cleanup Queue
 *
 * 臨時帳號清理 — 每小時執行一次，刪除 expires_at 已過的 temp_users
 * （daodaoedu/daodao-storage#103）。
 */

import { Queue } from 'bullmq';
import { getQueueConnection } from './connection';
import { loggerService } from '../services/logging/logger.service';

// ─── Queue 名稱 ────────────────────────────────────────────────────────────────

export const TEMP_USER_CLEANUP_QUEUE_NAME = 'temp-user-cleanup';

// ─── Job Data 型別 ─────────────────────────────────────────────────────────────

/** 臨時帳號清理 job data（repeatable，無額外 payload） */
export type TempUserCleanupJobData = Record<string, never>;

// ─── Queue 建立 ────────────────────────────────────────────────────────────────

/**
 * 建立 Temp User Cleanup Queue
 */
export function createTempUserCleanupQueue(): Queue<TempUserCleanupJobData> {
  const connection = getQueueConnection();

  const queue = new Queue<TempUserCleanupJobData>(TEMP_USER_CLEANUP_QUEUE_NAME, {
    connection,
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: 'exponential', delay: 5000 },
      removeOnComplete: { count: 100, age: 24 * 60 * 60 },
      removeOnFail: { count: 50, age: 7 * 24 * 60 * 60 },
    },
  });

  loggerService.info('Temp user cleanup queue created', { queueName: TEMP_USER_CLEANUP_QUEUE_NAME });
  return queue;
}

// ─── 註冊 Repeatable Job ──────────────────────────────────────────────────────

/**
 * 註冊臨時帳號清理排程 — 每小時 15 分執行（錯開整點的其他排程）
 */
export async function registerTempUserCleanupScheduledJobs(
  queue: Queue<TempUserCleanupJobData>,
): Promise<void> {
  if (process.env.DISABLE_SCHEDULED_JOBS === 'true') return;

  await queue.add(
    'temp-user-cleanup',
    {},
    {
      repeat: { pattern: '15 * * * *' },
      jobId: 'temp-user-cleanup-scheduler',
    },
  );

  loggerService.info('Temp user cleanup scheduled job registered', {
    cron: '15 * * * *',
  });
}
