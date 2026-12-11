/**
 * Temp User Cleanup Worker
 *
 * 每小時刪除 expires_at < now() 的 temp_users。
 * 臨時帳號登入／refresh 時會把 expires_at 延長為 30 天後，
 * 所以只有 30 天沒再使用、也沒完成註冊的臨時帳號會被刪除。
 */

import { Worker } from 'bullmq';
import { getQueueConnection } from './connection';
import { loggerService } from '../services/logging/logger.service';
import { deleteExpiredTempUsers } from '../services/auth/temp-user-expiry.service';
import {
  TEMP_USER_CLEANUP_QUEUE_NAME,
  type TempUserCleanupJobData,
} from './temp-user-cleanup.queue';

// ─── 處理邏輯 ──────────────────────────────────────────────────────────────────

/** 執行一次清理，回傳刪除筆數 */
export async function processTempUserCleanupJob(): Promise<number> {
  const deleted = await deleteExpiredTempUsers();
  loggerService.info('[temp-user-cleanup-worker] Expired temp users deleted', { deleted });
  return deleted;
}

// ─── Worker 建立 ───────────────────────────────────────────────────────────────

export function createTempUserCleanupWorker(): Worker<TempUserCleanupJobData> {
  const worker = new Worker<TempUserCleanupJobData>(
    TEMP_USER_CLEANUP_QUEUE_NAME,
    async () => {
      await processTempUserCleanupJob();
    },
    {
      connection: getQueueConnection(),
      concurrency: 1,
    },
  );

  worker.on('failed', (job, err) => {
    loggerService.error('[temp-user-cleanup-worker] Job failed', {
      jobId: job?.id,
      error: err.message,
    });
  });

  loggerService.info('[temp-user-cleanup-worker] Worker started');
  return worker;
}

export async function closeTempUserCleanupWorker(worker: Worker): Promise<void> {
  await worker.close();
  loggerService.info('[temp-user-cleanup-worker] Worker closed');
}
