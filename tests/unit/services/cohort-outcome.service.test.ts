import { prismaMock, setupTransactionMock } from '@tests/utils/prisma-mock';
jest.mock('@/services/database/prisma.service', () => ({ prisma: prismaMock }));
const aiPost = jest.fn();
let aiConfigured = true;
jest.mock('@/services/ai-backend.client', () => {
  class AiBackendError extends Error { constructor(public readonly code: string, message: string, public readonly status: number | null = null) { super(message); } }
  return { AiBackendError, aiBackendClient: { post: (...args: unknown[]): unknown => aiPost(...args), isConfigured: (): boolean => aiConfigured } };
});
const resolveApiKey = jest.fn();
jest.mock('@/services/organization-ai-credential.service', () => ({ organizationAiCredentialService: { resolveApiKey: (...args: unknown[]): unknown => resolveApiKey(...args) } }));
import { cohortOutcomeService } from '@/services/cohort-outcome.service';
import { ConflictError, NotFoundError, ServiceUnavailableError, TooManyRequestsError } from '@/middleware/error.middleware';

const now = new Date('2026-09-11T12:00:00.000Z');
const cohort = { id: 8, display_name: '夏季團', start_date: new Date('2026-07-01T00:00:00.000Z'), end_date: new Date('2026-08-31T00:00:00.000Z'), program: { name: '自主學習', organization_id: 1, organization: { status: 'active', timezone: 'Asia/Taipei', organization_members: [{ id: 1 }] } } };
const allow = (override: Partial<typeof cohort> = {}) => prismaMock.cohorts.findFirst.mockResolvedValue({ ...cohort, ...override } as never);
const summaryRow = (version: number, source = 'manual') => ({ id: version, version, source, content: `v${version}`, provider: null, model_name: null, generated_at: null, is_current: true, created_at: now, creator: { id: 42, nickname: '帶領人' } });

describe('cohortOutcomeService', () => {
  beforeEach(() => { setupTransactionMock(); aiPost.mockReset(); resolveApiKey.mockReset(); aiConfigured = true; });

  it('derives the phase from the cohort dates in the organization timezone', () => {
    expect(cohortOutcomeService.resolvePhase(cohort, 'Asia/Taipei', now)).toBe('ended');
    expect(cohortOutcomeService.resolvePhase({ ...cohort, end_date: new Date('2026-09-30T00:00:00.000Z') }, 'Asia/Taipei', now)).toBe('in_progress');
    expect(cohortOutcomeService.resolvePhase({ ...cohort, start_date: new Date('2026-10-01T00:00:00.000Z') }, 'Asia/Taipei', now)).toBe('not_started');
  });

  /**
   * daodao#576 成果：FR-019（TP-022）進度沿用詳情頁、FR-015 打卡依實踐期間、FR-027 同名不同模板分開、FR-013 留言口徑。
   * 小明：28 天、每週最低 4 天 → 最低目標 16；有效打卡 6 次；詳情頁 progress_percentage = 66.67。
   * 小華：同名「晨間書寫」但不同模板，07/01–08/31 無 duration_days（以起訖 62 天計）、每週最低 3 天 → ceil(62/7×3)=27；progress NULL → 詳情頁顯示 20。
   */
  const seedOutcome = () => {
    const d = (value: string) => new Date(`${value}T00:00:00.000Z`);
    prismaMock.practices.findMany.mockResolvedValue([
      { id: 7, user_id: 5, template_id: 1, title: '個人標題', start_date: d('2026-07-01'), end_date: d('2026-07-28'), status: 'active', progress_percentage: 66.67, frequency_min_days: 4, frequency_max_days: 7, duration_days: 28, practice_templates: { title: '晨間書寫' } },
      { id: 8, user_id: 6, template_id: 2, title: '晨間書寫', start_date: d('2026-07-01'), end_date: d('2026-08-31'), status: 'draft', progress_percentage: null, frequency_min_days: 3, frequency_max_days: 5, duration_days: null, practice_templates: { title: '晨間書寫' } }
    ] as never);
    prismaMock.practice_checkins.findMany.mockResolvedValue([
      ...[1, 2, 3, 4, 5, 6].map(dayOfMonth => ({ id: 100 + dayOfMonth, practice_id: 7, user_id: 5, checkin_date: d(`2026-07-0${dayOfMonth}`), created_at: new Date(`2026-07-0${dayOfMonth}T04:00:00.000Z`), mood: null, note: null })),
      // 實踐期間外（08/31 之後）
      { id: 200, practice_id: 8, user_id: 6, checkin_date: d('2026-09-02'), created_at: new Date('2026-09-02T04:00:00.000Z'), mood: null, note: null }
    ] as never);
    prismaMock.comments.findMany.mockResolvedValue([
      { id: 1, user_id: 6, target_type: 'checkin', target_id: 103, parent_id: null, visibility: 'public', created_at: new Date('2026-07-10T04:00:00.000Z') },
      { id: 2, user_id: 5, target_type: 'practice', target_id: 7, parent_id: null, visibility: 'public', created_at: new Date('2026-07-09T04:00:00.000Z') },
      { id: 3, user_id: 42, target_type: 'practice', target_id: 8, parent_id: null, visibility: 'private', created_at: new Date('2026-07-09T04:00:00.000Z') },
      // 小明對小華的私密留言：帶領人看不到 → 不計
      { id: 4, user_id: 5, target_type: 'practice', target_id: 8, parent_id: null, visibility: 'private', created_at: new Date('2026-07-09T04:00:00.000Z') }
    ] as never);
    prismaMock.cohort_enrollments.count.mockResolvedValue(12);
    prismaMock.users.findMany.mockResolvedValue([{ id: 5, nickname: '小明', contacts: null }, { id: 6, nickname: '小華', contacts: { photo_url: 'a.png' } }] as never);
    prismaMock.$queryRaw.mockResolvedValue([{ used: 1n }] as never);
    prismaMock.cohort_outcome_summaries.findMany.mockResolvedValue([] as never);
  };

  it('reports progress from the detail-page field, check-in count and minimum target separately (FR-019, TP-022/TP-023)', async () => {
    allow();
    seedOutcome();
    const result = await cohortOutcomeService.get(2, 8, { id: 42, role: '' }, now);
    const byUser = Object.fromEntries(result.participantProgress.map(row => [row.nickname, row]));
    expect(byUser['小明']).toEqual(expect.objectContaining({ progressPercentage: 66.67, checkinCount: 6, minimumTargetCount: 16 }));
    expect(byUser['小華']).toEqual(expect.objectContaining({ progressPercentage: 20, checkinCount: 1, minimumTargetCount: 27, avatar: 'a.png' }));
  });

  it('counts in-period check-ins, groups same-named templates apart and applies the FR-013 comment rules (TP-024)', async () => {
    allow();
    seedOutcome();
    const result = await cohortOutcomeService.get(2, 8, { id: 42, role: '' }, now);
    // 期間外的 09/02 打卡不計；留言 1、2、3 可見，總數按本體去重 = 3
    expect(result.overview).toEqual({ participants: 12, activatedPractices: 1, checkins: 6, comments: 3 });
    expect(result.practiceOutcomes.map(row => [row.key, row.title, row.participants, row.started, row.checkins, row.comments])).toEqual([
      ['template:1', '晨間書寫', 1, 1, 6, 2],
      ['template:2', '晨間書寫', 1, 0, 0, 1]
    ]);
    const byUser = Object.fromEntries(result.participantProgress.map(row => [row.nickname, row]));
    // 小華在小明打卡下留言 → 小華發表 +1、小明收到 +1；小明在自己實踐下留言只算收到、不算發表
    expect(byUser['小明']).toEqual(expect.objectContaining({ receivedCommentCount: 2, publishedCommentCount: 0, practiceGroup: 'template:1', lastActivityAt: new Date('2026-07-10T04:00:00.000Z') }));
    expect(byUser['小華']).toEqual(expect.objectContaining({ receivedCommentCount: 1, publishedCommentCount: 1, practiceGroup: 'template:2' }));
  });

  it('assembles summary versions and AI availability', async () => {
    allow();
    seedOutcome();
    prismaMock.cohort_outcome_summaries.findMany.mockResolvedValue([summaryRow(2, 'platform_ai'), { ...summaryRow(1), is_current: false }] as never);
    prismaMock.organization_ai_credentials.findUnique.mockResolvedValue({ status: 'verified', provider: 'openai', key_last4: 'ABCD' } as never);
    prismaMock.cohort_stat_snapshots.findFirst.mockResolvedValue({ computed_at: new Date('2026-09-01T00:00:00.000Z') } as never);
    const result = await cohortOutcomeService.get(2, 8, 42, now);
    expect(result.phase).toBe('ended');
    expect(result.finalizedAt).toEqual(new Date('2026-09-01T00:00:00.000Z'));
    expect(result.summary.current).toEqual(expect.objectContaining({ version: 2, source: 'platform_ai' }));
    expect(result.summary.versions).toHaveLength(2);
    expect(result.ai).toEqual({ platformAvailable: true, ownKey: { status: 'verified', provider: 'openai', keyLast4: 'ABCD' }, platformDailyLimit: 5, platformUsedToday: 1 });
    expect(JSON.stringify(result)).not.toMatch(/absent|ranking|rank/);
  });

  it('does not advertise a retired provider as a verified own key', async () => {
    allow();
    seedOutcome();
    prismaMock.organization_ai_credentials.findUnique.mockResolvedValue({ status: 'verified', provider: 'groq', key_last4: 'ABCD' } as never);
    const result = await cohortOutcomeService.get(2, 8, 42, now);
    expect(result.ai.ownKey).toEqual({ status: 'unset', provider: 'openai', keyLast4: null });
  });

  it('404s on unknown cohorts', async () => {
    prismaMock.cohorts.findFirst.mockResolvedValue(null);
    await expect(cohortOutcomeService.get(2, 99, 42, now)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('blocks own-key mode until the organization key is set, and invalid keys with a clear message', async () => {
    allow();
    prismaMock.organization_ai_credentials.findUnique.mockResolvedValue(null);
    await expect(cohortOutcomeService.generateSummary(2, 8, 42, { mode: 'own' }, 'jwt', now)).rejects.toThrow('請先到組織設定完成 AI API key 設定');
    prismaMock.organization_ai_credentials.findUnique.mockResolvedValue({ status: 'invalid' } as never);
    await expect(cohortOutcomeService.generateSummary(2, 8, 42, { mode: 'own' }, 'jwt', now)).rejects.toBeInstanceOf(ConflictError);
    expect(aiPost).not.toHaveBeenCalled();
  });

  it('enforces the platform daily limit per cohort', async () => {
    allow();
    prismaMock.$queryRaw.mockResolvedValue([{ used: 5n }] as never);
    await expect(cohortOutcomeService.generateSummary(2, 8, 42, { mode: 'platform' }, 'jwt', now)).rejects.toBeInstanceOf(TooManyRequestsError);
    expect(aiPost).not.toHaveBeenCalled();
  });

  it('fails own-key summaries with the credential 503 and sends nothing to ai-backend when the AI keyring is unavailable', async () => {
    allow();
    prismaMock.organization_ai_credentials.findUnique.mockResolvedValue({ status: 'verified' } as never);
    resolveApiKey.mockRejectedValue(new ServiceUnavailableError('AI 憑證加密設定未完成'));
    await expect(cohortOutcomeService.generateSummary(2, 8, 42, { mode: 'own' }, 'jwt', now)).rejects.toEqual(expect.objectContaining({ statusCode: 503, message: 'AI 憑證加密設定未完成' }));
    expect(aiPost).not.toHaveBeenCalled();
  });

  it('sends anonymised checkins and public comments to ai-backend with the own key, then stores a new current version', async () => {
    allow();
    prismaMock.organization_ai_credentials.findUnique.mockResolvedValue({ status: 'set' } as never);
    resolveApiKey.mockResolvedValue({ provider: 'openai', apiKey: 'sk-own-key' });
    // collectSummaryInput 先撈場次打卡 id 對照表（id 查詢），再撈有筆記的打卡（note 查詢）
    prismaMock.practice_checkins.findMany
      .mockResolvedValueOnce([{ id: 100, practices: { title: '晨間書寫', practice_templates: null } }] as never)
      .mockResolvedValueOnce([{ user_id: 5, note: '今天讀了兩頁', mood: 'good', created_at: new Date('2026-08-02T00:00:00.000Z'), practices: { title: '個人標題', practice_templates: { title: '晨間書寫' } } }, { user_id: 6, note: '寫了三行', mood: null, created_at: new Date('2026-08-01T00:00:00.000Z'), practices: { title: '晨間書寫', practice_templates: null } }] as never);
    prismaMock.comments.findMany.mockResolvedValue([{ user_id: 2, content: '寫得很好', created_at: new Date('2026-08-03T00:00:00.000Z'), target_id: 100 }, { user_id: 2, content: '不在本場次', created_at: now, target_id: 999 }] as never);
    prismaMock.$queryRaw.mockResolvedValueOnce([{ participants: 2n, checkins: 2n }] as never);
    aiPost.mockResolvedValue({ summary: '  這一期大家很投入。  ', provider: 'openai', model: 'gpt-4o-mini', usage: { tokens: 321 } });
    prismaMock.cohort_outcome_summaries.findFirst.mockResolvedValue({ version: 3 } as never);
    prismaMock.cohort_outcome_summaries.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.cohort_outcome_summaries.create.mockImplementation((async (args: { data: Record<string, unknown> }) => ({ ...summaryRow(4, 'own_ai'), content: args.data.content, provider: args.data.provider, model_name: args.data.model_name, generated_at: args.data.generated_at })) as never);

    const version = await cohortOutcomeService.generateSummary(2, 8, 42, { mode: 'own' }, 'jwt-token', now);
    const [path, body, options] = aiPost.mock.calls[0] as [string, { entries: Array<Record<string, unknown>>; apiKey?: string; provider?: string; cohort: Record<string, unknown> }, { userToken: string }];
    expect(path).toBe('/api/v1/cohort-summary/generate');
    expect(options.userToken).toBe('jwt-token');
    expect(body.apiKey).toBe('sk-own-key');
    expect(body.cohort).toEqual(expect.objectContaining({ name: '夏季團', phase: 'ended', participants: 2 }));
    expect(body.entries.map(entry => entry.participant)).toEqual(['參與者 2', '參與者 1', '參與者 3']);
    expect(body.entries.some(entry => entry.text === '不在本場次')).toBe(false);
    // 留言查詢必須鎖在本場次的打卡 id 內，不能撈全站最近 N 筆再過濾
    expect(prismaMock.comments.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ target_type: 'checkin', target_id: { in: [100] } }) }));
    expect(JSON.stringify(body)).not.toContain('小明');
    expect(prismaMock.cohort_outcome_summaries.updateMany).toHaveBeenCalledWith({ where: { cohort_id: 8, is_current: true }, data: { is_current: false } });
    expect(prismaMock.cohort_outcome_summaries.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ version: 4, source: 'own_ai', content: '這一期大家很投入。', provider: 'openai', model_name: 'gpt-4o-mini', created_by: 42 }) }));
    expect(version).toEqual(expect.objectContaining({ version: 4, source: 'own_ai', content: '這一期大家很投入。', isCurrent: true }));
  });

  it('turns ai-backend failures into 409 / 429 instead of 500', async () => {
    allow();
    // collectSummaryInput 每次呼叫會打兩次 findMany（筆記、對照表）；兩輪嘗試共四次
    prismaMock.practice_checkins.findMany.mockImplementation((async (args: { select?: { note?: boolean } }) => (args.select?.note ? [{ user_id: 5, note: 'x', mood: null, created_at: now, practices: { title: 't', practice_templates: null } }] : [])) as never);
    prismaMock.comments.findMany.mockResolvedValue([] as never);
    // 同一個 mock 同時餵額度查詢（used）與 collectSummaryInput 的統計列
    prismaMock.$queryRaw.mockResolvedValue([{ used: 0n, participants: 1n, checkins: 1n }] as never);
    const { AiBackendError } = jest.requireMock('@/services/ai-backend.client') as { AiBackendError: new (code: string, message: string) => Error };
    aiPost.mockRejectedValueOnce(new AiBackendError('rate_limited', '太頻繁'));
    await expect(cohortOutcomeService.generateSummary(2, 8, 42, { mode: 'platform' }, null, now)).rejects.toBeInstanceOf(TooManyRequestsError);
    aiPost.mockRejectedValueOnce(new AiBackendError('timeout', '逾時'));
    await expect(cohortOutcomeService.generateSummary(2, 8, 42, { mode: 'platform' }, null, now)).rejects.toBeInstanceOf(ConflictError);
  });

  it('stores a manual edit as a new version and rejects blank content', async () => {
    allow();
    prismaMock.cohort_outcome_summaries.findFirst.mockResolvedValue({ version: 1 } as never);
    prismaMock.cohort_outcome_summaries.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.cohort_outcome_summaries.create.mockResolvedValue({ ...summaryRow(2), content: '人工修訂' } as never);
    const version = await cohortOutcomeService.editSummary(2, 8, 42, { content: '  人工修訂  ' });
    expect(version).toEqual(expect.objectContaining({ version: 2, source: 'manual', content: '人工修訂' }));
    expect(prismaMock.cohort_outcome_summaries.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ version: 2, source: 'manual', content: '人工修訂', prompt_version: null }) }));
    await expect(cohortOutcomeService.editSummary(2, 8, 42, { content: '   ' })).rejects.toBeInstanceOf(ConflictError);
  });

  it('records a PDF export with the FRD filename rule', async () => {
    allow();
    const result = await cohortOutcomeService.recordReportExport(2, 8, 42, undefined, now);
    expect(result.filename).toBe('夏季團_成果報告_20260911.pdf');
    expect(prismaMock.$executeRaw).toHaveBeenCalled();
  });
});
