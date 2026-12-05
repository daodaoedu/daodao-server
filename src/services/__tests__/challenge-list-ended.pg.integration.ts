import { randomUUID } from 'node:crypto';
import { prisma } from '../database/prisma.service';
import { challengeService } from '../challenge.service';

/**
 * daodao#570（2026-12-02 PM 驗收）：探索共同挑戰頁有「已結束」分區與篩選，
 * 列表 API 要回已發布、主題未封存的已結束挑戰（FR-CC-04：結束後仍可查看歷史足跡）。
 * 草稿與已封存主題的挑戰仍不出現。
 * Run only through `pnpm test:local -- --config jest.pg.config.js <this file>` (disposable PostgreSQL).
 */
describe('challenge explore list includes ended challenges (#570)', () => {
  const prefix = `list570_${randomUUID()}`;
  const day = (n: number) => new Date(Date.now() + n * 86400000);
  let org: number;

  const createChallenge = async (
    name: string,
    start: number,
    end: number,
    opts: { status?: string; archived?: boolean } = {}
  ) => {
    const program = await prisma.programs.create({
      data: { organization_id: org, name: `${prefix}_${name}`, kind: 'challenge', archived_at: opts.archived ? new Date() : null }
    });
    return prisma.cohorts.create({
      data: {
        program_id: program.id,
        slug: randomUUID(),
        display_name: `${prefix}_${name}`,
        start_date: day(start),
        end_date: day(end),
        status: opts.status ?? 'published'
      }
    });
  };

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL ?? '');
    if (url.hostname !== '127.0.0.1' || url.pathname !== '/daodao_test') throw new Error('Only the disposable test:local PostgreSQL may run these tests');
    org = (await prisma.organization.create({ data: { name: prefix, status: 'active' } })).id;
  });

  afterAll(async () => { await prisma.$disconnect(); });

  it('lists published ended challenges with runStatus ended, alongside upcoming and ongoing', async () => {
    const upcoming = await createChallenge('upcoming', 10, 20);
    const ongoing = await createChallenge('ongoing', -5, 5);
    const ended = await createChallenge('ended', -30, -10);

    const list = await challengeService.list(null);
    const statusById = new Map(list.map(item => [item.id, item.runStatus]));

    expect(statusById.get(upcoming.id)).toBe('upcoming');
    expect(statusById.get(ongoing.id)).toBe('ongoing');
    expect(statusById.get(ended.id)).toBe('ended');
  });

  it('still hides draft challenges and challenges whose theme is archived', async () => {
    const draft = await createChallenge('draft_ended', -30, -10, { status: 'draft' });
    const archived = await createChallenge('archived_ended', -30, -10, { archived: true });

    const ids = (await challengeService.list(null)).map(item => item.id);

    expect(ids).not.toContain(draft.id);
    expect(ids).not.toContain(archived.id);
  });
});
