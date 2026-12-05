/**
 * 實踐結束信 PE07／PE08（daodao#598 FR-002、Q-002）
 * 結束信要直達總結頁回顧區；PE08 不再導去探索更多實踐
 */
import { prismaMock } from '@tests/utils/prisma-mock';

jest.mock('@/services/database/prisma.service', () => ({ prisma: prismaMock }));
jest.mock('@/services/logging/logger.service', () => ({
  loggerService: { info: jest.fn(), error: jest.fn(), warn: jest.fn() }
}));
jest.mock('@/queues', () => ({ enqueuePracticeEmail: jest.fn() }));

import { generateFinalSummaryEmailContent } from '@/services/email/practice-email.service';
import type { FinalSummaryEmailVariables } from '@/types/email';

const PRACTICE_UUID = '11111111-1111-4111-8111-111111111111';

const variables = (code: 'PE07' | 'PE08'): FinalSummaryEmailVariables => ({
  code,
  userName: '小島',
  userEmail: 'island@example.com',
  practiceTitle: '每日閱讀',
  practiceId: PRACTICE_UUID,
  practiceUrl: `https://daodao.test/practices/${PRACTICE_UUID}`,
  durationDays: 14,
  totalCheckIns: code === 'PE07' ? 5 : 0,
  targetCheckIns: 10,
  progressPercentage: 50
} as FinalSummaryEmailVariables);

describe('generateFinalSummaryEmailContent', () => {
  const originalFrontendUrl = process.env.FRONTEND_URL;
  beforeAll(() => { process.env.FRONTEND_URL = 'https://daodao.test'; });
  afterAll(() => { process.env.FRONTEND_URL = originalFrontendUrl; });

  const reflectionUrl = `https://daodao.test/practices/${PRACTICE_UUID}/summary?writeReflection=1#practice-reflection`;

  it('PE07 的按鈕是「寫下我的回顧」，連到總結頁回顧區', () => {
    const { html } = generateFinalSummaryEmailContent('PE07', variables('PE07'));
    expect(html).toContain('寫下我的回顧');
    expect(html).toContain(`href="${reflectionUrl}"`);
    expect(html).not.toContain('觀看你的實踐總結');
  });

  it('PE08 保留「寫下我的回顧」與下一步段落，移除「探索更多實踐」', () => {
    const { html } = generateFinalSummaryEmailContent('PE08', variables('PE08'));
    expect(html).toContain('寫下我的回顧');
    expect(html).toContain(`href="${reflectionUrl}"`);
    expect(html).toContain('接下來，你可以怎麼做呢？');
    expect(html).not.toContain('探索更多實踐');
    expect(html).not.toContain('href="https://daodao.test/practices"');
  });
});
