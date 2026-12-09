/**
 * 臨時帳號（temp_users）到期時間
 *
 * 對應 daodao-storage migration 117：expires_at 建立時為 30 天後；
 * 每次登入／refresh 延長為 30 天後（滑動視窗）；過期且未完成註冊的列由每小時清理工作刪除。
 */

import { prisma } from '../database/prisma.service';

/** 臨時帳號未活動多久後到期（與 storage 的 DEFAULT now() + 30 days 一致） */
export const TEMP_USER_TTL_DAYS = 30;

const TEMP_USER_TTL_MS = TEMP_USER_TTL_DAYS * 24 * 60 * 60 * 1000;

/** 從 now 起算的到期時間 */
export const tempUserExpiresAt = (now: Date = new Date()): Date => new Date(now.getTime() + TEMP_USER_TTL_MS);

/**
 * 臨時帳號又被使用（登入、refresh）時延長到期時間。
 * 列已不存在（已完成註冊或已被清理）時不做事，不改變呼叫端原本的結果。
 */
export const extendTempUserExpiry = async (tempUserId: number): Promise<void> => {
  await prisma.temp_users.updateMany({
    where: { id: tempUserId },
    data: { expires_at: tempUserExpiresAt() }
  });
};

/** 刪除已過期的臨時帳號，回傳刪除筆數 */
export const deleteExpiredTempUsers = async (): Promise<number> =>
  prisma.$executeRaw`DELETE FROM temp_users WHERE expires_at < now()`;
