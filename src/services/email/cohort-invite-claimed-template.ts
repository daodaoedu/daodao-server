/**
 * 「你的個人邀請已被其他帳號使用」通知信（daodao#619）
 *
 * 個人邀請連結被登入信箱不同的帳號用來加入時，寄給受邀信箱。
 * 只帶加入者暱稱，不帶加入者的帳號信箱；不設 reply-to，請收件人直接聯絡開營組織。
 * 後台 slug：cohort-invite-claimed（daodao-storage migration 114）；此檔是查無模板時的程式碼 fallback。
 */

import { escapeHtml } from '../../utils/sanitize';
import type { EmailTemplateContent } from '../../types/email';
import { EMAIL_COLORS, generateStandardEmail } from './base-template';

export interface CohortInviteClaimedEmailData {
  /** 開營組織名稱 */
  organizationName: string;
  /** 期名稱（cohorts.display_name） */
  cohortName: string;
  /** 加入帳號的暱稱；沒有暱稱時由呼叫端給預設稱呼 */
  joinerName: string;
}

export const COHORT_INVITE_CLAIMED_TITLE = '個人邀請已被其他帳號使用';

export const cohortInviteClaimedSubject = (cohortName: string): string =>
  `你收到的「${cohortName}」個人邀請已被其他帳號使用`;

export function generateCohortInviteClaimedEmail(data: CohortInviteClaimedEmailData): EmailTemplateContent {
  const organization = escapeHtml(data.organizationName);
  const cohort = escapeHtml(data.cohortName);
  const joiner = escapeHtml(data.joinerName);
  const paragraph = (text: string): string =>
    `<p style="margin: 0 0 16px; font-size: 15px; color: ${EMAIL_COLORS.textPrimary}; line-height: 1.6;">${text}</p>`;

  return generateStandardEmail({
    title: COHORT_INVITE_CLAIMED_TITLE,
    subject: cohortInviteClaimedSubject(data.cohortName),
    preheader: `如果不是你本人，請聯絡${organization}`,
    content: [
      paragraph('你好，'),
      paragraph(`${organization} 寄給你的「${cohort}」個人邀請連結，剛剛被另一個島島帳號「${joiner}」用來加入本期，這個帳號的登入信箱和收到邀請的信箱不同。`),
      paragraph('如果那是你用其他信箱註冊的帳號，不需要做任何事。'),
      paragraph(`如果不是你本人，邀請連結可能被轉傳了，請直接聯絡 ${organization}，由他們確認並處理本期參與者名單。`),
      `<p style="margin: 0; font-size: 14px; color: ${EMAIL_COLORS.textSecondary}; line-height: 1.6;">這封信由系統自動寄出，請不要直接回覆。</p>`
    ].join('')
  });
}
