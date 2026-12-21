/**
 * 通知摘要 Email 模板
 *
 * 各 section 依通知事件的內容排序：
 * 1. partnerEvents   - 學習夥伴動態（問責感最強）
 * 2. interactionEvents - 有人與你互動（被看見的動力）
 * 3. activityEvents  - 你關注的人有新動態（探索、同儕效應）
 * 4. p2Events        - 追蹤、共鳴及路線圖回饋
 */

import {
  EMAIL_COLORS,
  generateEmailHead,
  generateEmailWrapper,
  generateBanner,
  generateFooter,
  generateCtaButton,
} from './base-template';
import { escapeHtml, sanitizeUrl } from '../../utils/sanitize';
import { NOTIFICATION_TYPES } from '../../constants/notification-type';

// ─── 型別定義 ──────────────────────────────────────────────────────────────────

export interface NotificationDigestP1Event {
  type: string;
  actorName: string;
  entityTitle?: string;
  content?: string;
  connectMessage?: string;
  chatNotificationKind?: 'mention' | 'general';
  url: string;
}

export interface NotificationDigestP2Event {
  type: string;
  actorName: string;
  count: number;
  entityType?: string;
  entityTitle?: string;
  url?: string;
}

export interface NotificationDigestData {
  recipientName: string;
  /** 學習夥伴動態（PartnerCheckinActivity 等） */
  partnerEvents: NotificationDigestP1Event[];
  /** 互動與群組訊息（Connect、comment、chat 等） */
  interactionEvents: NotificationDigestP1Event[];
  /** 你追蹤的人有新動態（PracticeCheckinActivity 等） */
  activityEvents: NotificationDigestP1Event[];
  /** 追蹤、共鳴及路線圖回饋 */
  p2Events: NotificationDigestP2Event[];
  unsubscribeUrl: string;
  settingsUrl: string;
  homeUrl: string;
  /** Dev 手動驗收的合成資料標記，不影響正常通知。 */
  testSample?: boolean;
}

// ─── 工具函式 ──────────────────────────────────────────────────────────────────

export function getEventLabel(type: string, chatNotificationKind?: 'mention' | 'general', fallback = type): string {
  if (type === NOTIFICATION_TYPES.CHAT_MESSAGE) {
    return chatNotificationKind === 'mention'
      ? '在群組聊天室提及了你'
      : '在群組聊天室傳送了新訊息';
  }

  const labels: Record<string, string> = {
    [NOTIFICATION_TYPES.CONNECT]:                   '想與你連結',
    [NOTIFICATION_TYPES.CONNECT_ACCEPTED]:          '接受了你的連結邀請',
    [NOTIFICATION_TYPES.USER_FOLLOWED]:             '開始追蹤你',
    [NOTIFICATION_TYPES.PRACTICE_FOLLOWED]:         '追蹤了你的主題實踐',
    [NOTIFICATION_TYPES.COMMENT]:                   '在你的內容留言',
    [NOTIFICATION_TYPES.COMMENT_REPLY]:             '回覆了你的留言',
    [NOTIFICATION_TYPES.MENTION]:                   '在內容中提及了你',
    [NOTIFICATION_TYPES.REACTION]:                  '對你的內容按了共鳴',
    [NOTIFICATION_TYPES.BUDDY_REQUEST]:             '想成為你的學習夥伴',
    [NOTIFICATION_TYPES.BUDDY_REQUEST_FOLLOWER]:    '發出了學習夥伴邀請',
    [NOTIFICATION_TYPES.BUDDY_ACCEPTED]:            '接受了你的夥伴邀請',
    [NOTIFICATION_TYPES.WISH_LINKED]:               '採納了你的許願，已納入路線圖',
    [NOTIFICATION_TYPES.ROADMAP_SHIPPED]:           '將你支持的項目標記為已完成',
    // 學習夥伴動態
    [NOTIFICATION_TYPES.PARTNER_CHECKIN_ACTIVITY]:  '完成了一次打卡',
    [NOTIFICATION_TYPES.PARTNER_UPDATE_ACTIVITY]:   '更新了主題實踐',
    // 一般追蹤動態
    [NOTIFICATION_TYPES.PRACTICE_CREATED]:          '建立了新的主題實踐',
    [NOTIFICATION_TYPES.PRACTICE_CHECKIN_ACTIVITY]: '完成了一次實踐打卡',
    [NOTIFICATION_TYPES.PRACTICE_UPDATE_ACTIVITY]:  '更新了主題實踐',
    [NOTIFICATION_TYPES.PRACTICE_FINISHED]:         '完成了主題實踐',
  };
  return labels[type] ?? fallback;
}

/** 單一觸發類型的主旨及開場文案。 */
interface DigestCopy {
  headline: string;
  intro: string;
}

const EVENT_COPY: Record<string, DigestCopy> = {
  [NOTIFICATION_TYPES.CONNECT]: { headline: '你收到新的連結邀請', intro: '有人想與你建立連結，去看看這份邀請吧！' },
  [NOTIFICATION_TYPES.CONNECT_ACCEPTED]: { headline: '你的連結邀請已被接受', intro: '有人接受了你的連結邀請，開啟新的交流吧！' },
  [NOTIFICATION_TYPES.COMMENT]: { headline: '有人在你的內容留言', intro: '你的分享收到了新留言，去看看對方想說什麼吧！' },
  [NOTIFICATION_TYPES.COMMENT_REPLY]: { headline: '有人回覆了你的留言', intro: '你有新的留言回覆，快去看看吧！' },
  [NOTIFICATION_TYPES.MENTION]: { headline: '有人在內容中提及了你', intro: '有人在社群內容中提及你，去看看相關內容吧！' },
  [NOTIFICATION_TYPES.CHAT_MESSAGE]: { headline: '你的群組聊天室有新訊息', intro: '群組聊天室有新訊息，前往查看最新對話吧！' },
  [NOTIFICATION_TYPES.BUDDY_REQUEST]: { headline: '你收到學習夥伴邀請', intro: '有人想成為你的學習夥伴，去看看這份邀請吧！' },
  [NOTIFICATION_TYPES.BUDDY_ACCEPTED]: { headline: '你的學習夥伴邀請已被接受', intro: '對方接受了你的邀請，一起探索與實踐吧！' },
  [NOTIFICATION_TYPES.BUDDY_REQUEST_FOLLOWER]: { headline: '你關注的人發出了學習夥伴邀請', intro: '你關注的人正在尋找學習夥伴，去看看他們的實踐吧！' },
  [NOTIFICATION_TYPES.PARTNER_CHECKIN_ACTIVITY]: { headline: '你的學習夥伴完成了打卡', intro: '你的學習夥伴又完成了一次打卡，去為他們加油吧！' },
  [NOTIFICATION_TYPES.PARTNER_UPDATE_ACTIVITY]: { headline: '你的學習夥伴更新了主題實踐', intro: '你的學習夥伴有了新的實踐內容，去看看他們的探索吧！' },
  [NOTIFICATION_TYPES.PRACTICE_CREATED]: { headline: '你關注的人建立了新的主題實踐', intro: '你關注或連結的人開始了新的實踐，去看看他們的探索吧！' },
  [NOTIFICATION_TYPES.PRACTICE_CHECKIN_ACTIVITY]: { headline: '你關注的主題實踐有新打卡', intro: '你關注的實踐有了新的打卡，去看看最新的學習紀錄吧！' },
  [NOTIFICATION_TYPES.PRACTICE_UPDATE_ACTIVITY]: { headline: '你關注的主題實踐有更新', intro: '你關注的實踐更新了內容，去看看有哪些新的想法吧！' },
  [NOTIFICATION_TYPES.PRACTICE_FINISHED]: { headline: '你關注的主題實踐已完成', intro: '你關注的實踐完成了一段學習旅程，去看看成果吧！' },
  [NOTIFICATION_TYPES.REACTION]: { headline: '有人對你的內容送出了共鳴', intro: '你的分享收到了共鳴，去看看這份回饋吧！' },
  [NOTIFICATION_TYPES.USER_FOLLOWED]: { headline: '有人開始追蹤你', intro: '有人想關注你的學習動態，去看看你的新追蹤者吧！' },
  [NOTIFICATION_TYPES.PRACTICE_FOLLOWED]: { headline: '有人追蹤了你的主題實踐', intro: '有人開始關注你的主題實踐，期待看見你的學習進展。' },
  [NOTIFICATION_TYPES.ROADMAP_SHIPPED]: { headline: '你支持的路線圖項目已完成', intro: '你曾支持的產品路線圖項目已完成，去看看最新成果吧！' },
};

/** 依事件類型及聊天室提及狀態取得文案。 */
function getEventCopy(event: NotificationDigestP1Event | NotificationDigestP2Event): DigestCopy | undefined {
  if (event.type === NOTIFICATION_TYPES.CHAT_MESSAGE && 'chatNotificationKind' in event && event.chatNotificationKind === 'mention') {
    return { headline: '有人在群組聊天室提及了你', intro: '群組聊天室有訊息提及你，前往查看相關對話吧！' };
  }
  return EVENT_COPY[event.type];
}

/** 只有同一觸發類型的摘要才使用該事件的專屬文案。 */
function getDigestCopy(data: NotificationDigestData): DigestCopy {
  const events = [...data.partnerEvents, ...data.interactionEvents, ...data.activityEvents, ...data.p2Events];
  const first = events.length > 0 ? getEventCopy(events[0]) : undefined;
  if (first && events.every(event => getEventCopy(event)?.headline === first.headline)) {
    return first;
  }
  return {
    headline: `你有 ${events.length} 則新動態`,
    intro: '你的島嶼有新動態，快去看看吧！',
  };
}

/** 夥伴動態卡片（橘色邊框，強調問責感） */
function generatePartnerEventCard(event: NotificationDigestP1Event): string {
  const safeName  = escapeHtml(event.actorName);
  const safeTitle = event.entityTitle ? escapeHtml(event.entityTitle) : '';
  const safeUrl   = sanitizeUrl(event.url);
  const label     = getEventLabel(event.type);
  const subtitle  = safeTitle
    ? `<span style="color: ${EMAIL_COLORS.textSecondary};">《${safeTitle}》</span>`
    : '';

  return `
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin-bottom: 12px;">
  <tr>
    <td style="border: 1px solid ${EMAIL_COLORS.divider}; border-left: 3px solid ${EMAIL_COLORS.brandOrange}; border-radius: 6px; padding: 14px 16px; background-color: #FFF8F0;">
      <p style="margin: 0; font-size: 15px; color: ${EMAIL_COLORS.textPrimary}; line-height: 1.5;">
        <strong>${safeName}</strong> ${label} ${subtitle}
      </p>
      <p style="margin: 10px 0 0 0;">
        <a href="${safeUrl}" style="font-size: 13px; color: ${EMAIL_COLORS.brandOrange}; text-decoration: underline;">去看看他的動態 &rarr;</a>
      </p>
    </td>
  </tr>
</table>`;
}

/** 互動通知卡片（青色邊框，強調被看見） */
function generateInteractionEventCard(event: NotificationDigestP1Event): string {
  const safeName    = escapeHtml(event.actorName);
  const safeTitle   = event.entityTitle ? escapeHtml(event.entityTitle) : '';
  const safeContent = event.content     ? escapeHtml(event.content)     : '';
  const safeMsg     = event.connectMessage ? escapeHtml(event.connectMessage) : '';
  const safeUrl     = sanitizeUrl(event.url);
  const label       = getEventLabel(event.type, event.chatNotificationKind);
  const subtitle    = safeTitle
    ? `<span style="color: ${EMAIL_COLORS.textSecondary};">《${safeTitle}》</span>`
    : '';
  const preview = safeContent
    ? `<p style="margin: 6px 0 0 0; font-size: 14px; color: ${EMAIL_COLORS.textSecondary}; line-height: 1.5; font-style: italic;">「${safeContent}」</p>`
    : safeMsg
    ? `<p style="margin: 6px 0 0 0; font-size: 14px; color: ${EMAIL_COLORS.textSecondary}; line-height: 1.5; font-style: italic;">「${safeMsg}」</p>`
    : '';

  return `
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin-bottom: 12px;">
  <tr>
    <td style="border: 1px solid ${EMAIL_COLORS.divider}; border-left: 3px solid ${EMAIL_COLORS.brandCyan}; border-radius: 6px; padding: 14px 16px; background-color: ${EMAIL_COLORS.bgContent};">
      <p style="margin: 0; font-size: 15px; color: ${EMAIL_COLORS.textPrimary}; line-height: 1.5;">
        <strong>${safeName}</strong> ${label} ${subtitle}
      </p>
      ${preview}
      <p style="margin: 10px 0 0 0;">
        <a href="${safeUrl}" style="font-size: 13px; color: ${EMAIL_COLORS.brandCyan}; text-decoration: underline;">${event.type === NOTIFICATION_TYPES.CHAT_MESSAGE ? '開啟聊天室' : '前往查看'} &rarr;</a>
      </p>
    </td>
  </tr>
</table>`;
}

/** 一般追蹤動態列表（輕量樣式，鼓勵探索） */
function generateActivityList(events: NotificationDigestP1Event[]): string {
  const rows = events.map(e => {
    const safeName  = escapeHtml(e.actorName);
    const safeTitle = e.entityTitle ? escapeHtml(e.entityTitle) : '';
    const safeUrl   = sanitizeUrl(e.url);
    const label     = getEventLabel(e.type);
    const titlePart = safeTitle
      ? `<span style="color: ${EMAIL_COLORS.textSecondary};">《${safeTitle}》</span>`
      : '';

    return `
<tr>
  <td style="padding: 8px 0; border-bottom: 1px solid ${EMAIL_COLORS.divider};">
    <p style="margin: 0; font-size: 14px; color: ${EMAIL_COLORS.textPrimary}; line-height: 1.5;">
      <strong>${safeName}</strong> ${label} ${titlePart}
      &nbsp;<a href="${safeUrl}" style="font-size: 13px; color: ${EMAIL_COLORS.brandCyan}; text-decoration: underline;">查看 &rarr;</a>
    </p>
  </td>
</tr>`;
  }).join('');

  return `
<table role="presentation" cellpadding="0" cellspacing="0" width="100%">
  ${rows}
</table>`;
}

/** P2 共鳴摘要列表 */
function generateP2Summary(events: NotificationDigestP2Event[]): string {
  const rows = events.map(e => {
    const safeName  = escapeHtml(e.actorName);
    const safeTitle = e.entityTitle ? escapeHtml(e.entityTitle) : '';
    const safeUrl   = e.url ? sanitizeUrl(e.url) : '';
    const countPart = e.count > 1 ? `等 <strong>${e.count}</strong> 人` : '';

    let description: string;
    if (e.type === NOTIFICATION_TYPES.REACTION) {
      const targets: Record<string, string> = { checkin: '打卡', comment: '留言', persona_answer: '人物誌回答' };
      const target = targets[e.entityType ?? ''];
      description = target
        ? `對你${safeTitle ? `在《${safeTitle}》的` : '的'}${target}按了共鳴`
        : safeTitle ? `對《${safeTitle}》按了共鳴` : getEventLabel(e.type);
    } else {
      const label     = getEventLabel(e.type);
      const titlePart = safeTitle ? ` 《${safeTitle}》` : '';
      description = `${label}${titlePart}`;
    }

    const ctaLink = safeUrl
      ? `&nbsp;<a href="${safeUrl}" style="font-size: 13px; color: ${EMAIL_COLORS.brandCyan}; text-decoration: underline;">查看 &rarr;</a>`
      : '';

    return `
<tr>
  <td style="padding: 8px 0; border-bottom: 1px solid ${EMAIL_COLORS.divider};">
    <p style="margin: 0; font-size: 14px; color: ${EMAIL_COLORS.textPrimary}; line-height: 1.5;">
      <strong>${safeName}</strong>${countPart} ${description}${ctaLink}
    </p>
  </td>
</tr>`;
  }).join('');

  return `
<table role="presentation" cellpadding="0" cellspacing="0" width="100%">
  ${rows}
</table>`;
}

// ─── Section 產生器 ────────────────────────────────────────────────────────────

function buildSection(
  title: string,
  titleColor: string,
  description: string,
  body: string
): string {
  return `
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin-bottom: 8px;">
  <tr>
    <td style="padding-bottom: 4px;">
      <h3 style="margin: 0; font-size: 17px; font-weight: 600; color: ${titleColor}; line-height: 150%;">
        ${title}
      </h3>
    </td>
  </tr>
  <tr>
    <td style="padding-bottom: 12px;">
      <p style="margin: 0; font-size: 14px; color: ${EMAIL_COLORS.textSecondary}; line-height: 1.5;">
        ${description}
      </p>
    </td>
  </tr>
</table>
${body}`;
}

function buildDivider(): string {
  return `
<table role="presentation" cellpadding="0" cellspacing="0" width="100%">
  <tr>
    <td style="padding: 16px 0;">
      <hr style="border: none; border-top: 1px solid ${EMAIL_COLORS.divider}; margin: 0;">
    </td>
  </tr>
</table>`;
}

// ─── 主要輸出函式 ───────────────────────────────────────────────────────────────

export function generateNotificationDigestSubject(data: NotificationDigestData): string {
  return `【島島阿學】${data.recipientName}，${getDigestCopy(data).headline}`;
}

export function generateNotificationDigestHtml(data: NotificationDigestData): string {
  const safeName        = escapeHtml(data.recipientName);
  const safeHomeUrl     = sanitizeUrl(data.homeUrl);
  const safeSettingsUrl = sanitizeUrl(data.settingsUrl);

  const hasPartner     = data.partnerEvents.length > 0;
  const hasInteraction = data.interactionEvents.length > 0;
  const hasActivity    = data.activityEvents.length > 0;
  const roadmapEvents  = data.p2Events.filter(event => event.type === NOTIFICATION_TYPES.ROADMAP_SHIPPED);
  const feedbackEvents = data.p2Events.filter(event => event.type !== NOTIFICATION_TYPES.ROADMAP_SHIPPED);
  const { headline, intro: headerBody } = getDigestCopy(data);

  const sections: string[] = [];

  if (hasPartner) {
    sections.push(buildSection(
      '🤝 你的學習夥伴有動態',
      EMAIL_COLORS.brandOrange,
      '他們正在行動，你呢？互相打氣，一起前進！',
      data.partnerEvents.map(generatePartnerEventCard).join('')
    ));
  }

  if (hasInteraction) {
    if (sections.length > 0) sections.push(buildDivider());
    sections.push(buildSection(
      '💬 互動與群組訊息',
      EMAIL_COLORS.brandCyan,
      '前往查看通知詳情。',
      data.interactionEvents.map(generateInteractionEventCard).join('')
    ));
  }

  if (hasActivity) {
    if (sections.length > 0) sections.push(buildDivider());
    sections.push(buildSection(
      '🌱 你關注的學習動態',
      EMAIL_COLORS.textSecondary,
      '看看他們在做什麼，也許能給你一些靈感。',
      generateActivityList(data.activityEvents)
    ));
  }

  if (feedbackEvents.length > 0) {
    if (sections.length > 0) sections.push(buildDivider());
    sections.push(buildSection(
      '✨ 追蹤與共鳴',
      EMAIL_COLORS.brandOrange,
      '看看大家送給你的關注與回饋。',
      generateP2Summary(feedbackEvents)
    ));
  }

  if (roadmapEvents.length > 0) {
    if (sections.length > 0) sections.push(buildDivider());
    sections.push(buildSection(
      '🎉 產品路線圖進度',
      EMAIL_COLORS.brandCyan,
      '查看你曾支持的項目與最新成果。',
      generateP2Summary(roadmapEvents)
    ));
  }

  const content = `
${data.testSample ? '<p style="margin: 0 0 16px; color: #925400; font-size: 14px; font-weight: 600;">DEV 測試資料 · 此封為通知文案驗收範例，並非真實發生的事件。</p>' : ''}
<!-- 問候語 -->
<table role="presentation" cellpadding="0" cellspacing="0" width="100%">
  <tr>
    <td style="padding-bottom: 12px;">
      <h2 style="margin: 0; font-size: 22px; font-weight: 700; color: ${EMAIL_COLORS.textHeading}; line-height: 150%; mso-line-height-rule: exactly;">
        ${safeName}，${escapeHtml(headline)}
      </h2>
    </td>
  </tr>
</table>

<table role="presentation" cellpadding="0" cellspacing="0" width="100%">
  <tr>
    <td style="padding-bottom: 28px;">
      <p style="margin: 0; font-size: 15px; color: ${EMAIL_COLORS.textPrimary}; line-height: 180%;">
        ${escapeHtml(headerBody)}
      </p>
    </td>
  </tr>
</table>

${sections.join('')}

<!-- 查看更多 -->
<table role="presentation" cellpadding="0" cellspacing="0" width="100%">
  <tr>
    <td style="padding-top: 28px; padding-bottom: 8px;" align="center">
      ${generateCtaButton({ text: '前往島島阿學', url: safeHomeUrl, color: 'cyan' })}
    </td>
  </tr>
</table>

<!-- 通知設定 -->
<table role="presentation" cellpadding="0" cellspacing="0" width="100%">
  <tr>
    <td style="padding-top: 12px;" align="center">
      <p style="margin: 0; font-size: 12px; color: ${EMAIL_COLORS.textSecondary};">
        <a href="${safeSettingsUrl}" style="color: ${EMAIL_COLORS.textSecondary};">調整通知設定</a>
      </p>
    </td>
  </tr>
</table>
`;

  return `${generateEmailHead(headline)}
${generateEmailWrapper({
    preheader: `${data.testSample ? 'DEV 測試資料 · ' : ''}${safeName}，${escapeHtml(headerBody)}`,
    content: `
    ${generateBanner()}
    <tr>
      <td class="main-content" style="padding: 32px 40px;">
        ${content}
      </td>
    </tr>
    ${generateFooter(sanitizeUrl(data.unsubscribeUrl))}
  `,
  })}`;
}
