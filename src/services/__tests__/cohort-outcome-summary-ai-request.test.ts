import { prismaMock } from '@tests/utils/prisma-mock';
jest.mock('../database/prisma.service', () => ({ prisma: prismaMock }));
jest.mock('../ai-backend.client', () => {
  const actual = jest.requireActual('../ai-backend.client');
  return { ...actual, aiBackendClient: { isConfigured: jest.fn(() => true), post: jest.fn() } };
});
import { aiBackendClient } from '../ai-backend.client';
import { cohortOutcomeService } from '../cohort-outcome.service';

const coachCohort = {
  id: 8, display_name: '夏季團', start_date: new Date('2026-10-01'), end_date: new Date('2026-12-31'),
  program: { name: '系列', organization_id: 2, organization: { status: 'active', timezone: 'Asia/Taipei', organization_members: [{ id: 1 }] } }
};
const createdAt = new Date('2026-12-10T02:00:00Z');

const arrangeGeneratableCohort = (): void => {
  prismaMock.cohorts.findFirst.mockResolvedValue(coachCohort as never);
  prismaMock.$queryRaw
    .mockResolvedValueOnce([{ used: 0n }] as never)
    .mockResolvedValueOnce([{ participants: 3n, checkins: 1n }] as never);
  prismaMock.practice_checkins.findMany
    .mockResolvedValueOnce([{ id: 11, practices: { title: '晨讀', practice_templates: null } }] as never)
    .mockResolvedValueOnce([{ user_id: 7, note: '讀完第一章', mood: 'good', created_at: createdAt, practices: { title: '晨讀', practice_templates: null } }] as never);
  prismaMock.comments.findMany.mockResolvedValue([] as never);
  prismaMock.$transaction.mockResolvedValue({
    id: 1, version: 1, source: 'platform_ai', content: '這一期大家很投入', provider: 'cloudflare', model_name: 'm', generated_at: createdAt, is_current: true, created_at: createdAt, creator: { id: 42, nickname: '帶領人' }
  } as never);
  (aiBackendClient.post as jest.Mock).mockResolvedValue({ summary: '這一期大家很投入', provider: 'cloudflare', model: 'm' });
};

describe('cohort summary request to ai-backend (#239)', () => {
  beforeEach(() => (aiBackendClient.post as jest.Mock).mockReset());

  it.each([
    ['session login without a JWT', null],
    ['a forwarded JWT', 'user-jwt']
  ])('names the coach checked by assertCoach as userId with %s', async (_name, userToken) => {
    arrangeGeneratableCohort();

    const version = await cohortOutcomeService.generateSummary(2, 8, 42, { mode: 'platform' }, userToken);

    expect(version.content).toBe('這一期大家很投入');
    expect(aiBackendClient.post).toHaveBeenCalledTimes(1);
    const [path, body, options] = (aiBackendClient.post as jest.Mock).mock.calls[0];
    expect(path).toBe('/api/v1/cohort-summary/generate');
    expect(body).toMatchObject({ userId: 42 });
    // older ai-backend deployments still authenticate the user from the forwarded JWT
    expect(options).toEqual({ userToken });
  });

  it('does not call ai-backend for a non-member, so the userId is always an authorized coach', async () => {
    prismaMock.cohorts.findFirst.mockResolvedValue({ ...coachCohort, program: { ...coachCohort.program, organization: { ...coachCohort.program.organization, organization_members: [] } } } as never);

    await expect(cohortOutcomeService.generateSummary(2, 8, 99, { mode: 'platform' }, 'user-jwt')).rejects.toMatchObject({ statusCode: 403 });
    expect(aiBackendClient.post).not.toHaveBeenCalled();
  });
});
