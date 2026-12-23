import { randomUUID } from 'node:crypto';
import { prisma } from '../database/prisma.service';
import { getProfilePortfolio, hasProfilePartnerAccess } from '../profile-portfolio.service';
import { findUserPractices } from '../practice.service';
import { activityService } from '../activity.service';

const now = new Date('2026-06-12T15:59:59Z');
const before = new Date('2026-06-01');
const end = new Date('2026-06-10');

interface CohortOptions {
  start_date?: Date;
  end_date?: Date;
  status?: string;
  visibility?: string;
  archived_at?: Date;
  deleted_at?: Date;
  tagline?: string;
}

interface Fixture {
  owner: number;
  user(): Promise<number>;
  organization(): Promise<number>;
  grant(organizationId: number, userId?: number): Promise<{ id: number }>;
  program(organizationId: number, kind?: string): Promise<number>;
  cohort(programId: number, options?: CohortOptions): Promise<number>;
}

/** Fresh entities per example; no ownership inferred from learner enrollment. */
async function fixture(): Promise<Fixture> {
  const role = await prisma.roles.findFirstOrThrow();
  const user = async (): Promise<number> => (await prisma.users.create({
    data: { role_id: role.id, mongo_id: randomUUID(), tag_list: [] }, select: { id: true }
  })).id;
  const owner = await user();
  const organization = async (): Promise<number> => (await prisma.organization.create({ data: { name: randomUUID() } })).id;
  const grant = (organization_id: number, user_id = owner): Promise<{ id: number }> =>
    prisma.organization_members.create({ data: { organization_id, user_id } });
  const program = async (organization_id: number, kind = 'lighthouse'): Promise<number> => (await prisma.programs.create({
    data: { organization_id, kind, name: randomUUID(), description: 'Series' }
  })).id;
  const cohort = async (program_id: number, options: CohortOptions = {}): Promise<number> => (await prisma.cohorts.create({
    data: {
      program_id, display_name: 'Workshop', slug: randomUUID(), start_date: before, end_date: end,
      status: 'published', visibility: 'public', interaction_modes: ['async', 'physical'],
      meeting_url: 'https://private.example/', ...options
    },
    select: { id: true }
  })).id;
  return { user, owner, organization, grant, program, cohort };
}

describe('public profile portfolios on disposable PostgreSQL', () => {
  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL ?? '');
    if (url.hostname !== '127.0.0.1' || url.pathname !== '/daodao_test') throw new Error('Disposable local PostgreSQL only');
  });
  afterAll(() => prisma.$disconnect());

  it('identifies challenge practices without a template, respecting profile visibility', async () => {
    const { owner, organization, program, cohort } = await fixture();
    const challenge = await cohort(await program(await organization(), 'challenge'));
    const common = { user_id: owner, status: 'active', practice_time_periods: [] };
    await prisma.practices.createMany({ data: [
      { ...common, title: 'personal', privacy_status: 'public' },
      { ...common, title: 'challenge', cohort_id: challenge, privacy_status: 'public' },
      { ...common, title: 'private', privacy_status: 'private' }
    ] });

    const visitor = await findUserPractices(owner, { status: 'all' }, false);
    expect(visitor.data).toHaveLength(2);
    expect(visitor.data).toEqual(expect.arrayContaining([
      expect.objectContaining({ title: 'challenge', isChallenge: true, isCohortPractice: false }),
      expect.objectContaining({ title: 'personal', isChallenge: false, isCohortPractice: false })
    ]));
    const mine = await findUserPractices(owner, { status: 'all' });
    expect(mine.data.map(item => item.title)).toContain('private');
  });

  it('lists equal timestamps in descending ID order across page boundaries', async () => {
    const { owner } = await fixture();
    for (const title of ['first', 'second', 'third']) {
      await prisma.practices.create({ data: {
        user_id: owner, title, status: 'active', privacy_status: 'public',
        created_at: before, updated_at: before, practice_time_periods: []
      } });
    }
    for (const sortBy of ['createdAt', 'updatedAt'] as const) {
      const titles: string[] = [];
      for (const page of [1, 2]) {
        const result = await findUserPractices(owner, { status: 'all', page, limit: 2, sortBy }, false);
        titles.push(...result.data.map(item => item.title));
      }
      expect(titles).toEqual(['third', 'second', 'first']);
    }
  });

  it('tracks each live grant and hides withdrawn, non-lighthouse and non-public activities', async () => {
    const { user, owner, organization, grant, program, cohort } = await fixture();
    const second = await user();
    const a = await organization();
    const b = await organization();
    const read = (): ReturnType<typeof getProfilePortfolio> => getProfilePortfolio(owner, now);
    const empty = { partner: false, recent: [], past: [] };
    expect(await read()).toEqual(empty);
    expect(await hasProfilePartnerAccess(owner)).toBe(false);
    const first = await grant(a);
    expect(await read()).toEqual({ ...empty, partner: true });
    expect(await hasProfilePartnerAccess(owner)).toBe(true);
    const series = await program(a);
    const visible = await cohort(series);
    const other = await cohort(await program(b));
    await cohort(series, { visibility: 'private' });
    await cohort(series, { status: 'draft' });
    await cohort(series, { status: 'archived', archived_at: before });
    await cohort(series, { deleted_at: before });
    await cohort(await program(a, 'challenge'));
    const withdrawn = await program(a);
    await cohort(withdrawn);
    await prisma.programs.update({ where: { id: withdrawn }, data: { archived_at: before } });
    expect((await read()).past.map(c => c.id)).toEqual([visible]);
    await grant(a, second);
    expect((await getProfilePortfolio(second, now)).past.map(c => c.id)).toEqual([visible]);
    await grant(b);
    expect((await read()).past.map(c => c.id)).toEqual([visible, other]);
    await prisma.organization_members.delete({ where: { id: first.id } });
    expect((await read()).past.map(c => c.id)).toEqual([other]);
    await prisma.organization.update({ where: { id: b }, data: { status: 'suspended' } });
    expect(await read()).toEqual(empty);
    expect(await hasProfilePartnerAccess(owner)).toBe(false);
    await prisma.organization_members.deleteMany({ where: { user_id: second } });
    expect(await getProfilePortfolio(second, now)).toEqual(empty);
  });

  it('matches anonymous detail, ending only after the last Taipei calendar day', async () => {
    const { owner, organization, grant, program, cohort } = await fixture();
    const org = await organization();
    await grant(org);
    const series = await program(org);
    const ongoing = await cohort(series, { end_date: new Date('2026-06-12'), tagline: 'Tagline' });
    const upcoming = await cohort(series, { start_date: new Date('2026-06-15'), end_date: new Date('2026-06-20') });
    const portfolio = await getProfilePortfolio(owner, now);
    expect(portfolio.recent).toEqual([
      { id: ongoing, title: 'Workshop', start: '2026-06-01', end: '2026-06-12', description: 'Tagline', format: 'async,physical' },
      { id: upcoming, title: 'Workshop', start: '2026-06-15', end: '2026-06-20', description: 'Series', format: 'async,physical' }
    ]);
    expect(portfolio).not.toHaveProperty('pastCount');
    expect(portfolio).not.toHaveProperty('joined');
    for (const event of portfolio.recent) {
      expect(await activityService.getDetail(event.id, null, now)).toMatchObject({ id: event.id, displayName: event.title });
    }
    const after = await getProfilePortfolio(owner, new Date('2026-06-12T16:00:00Z'));
    expect(after.past.map(c => c.id)).toEqual([ongoing]);
    expect(after.recent.map(c => c.id)).toEqual([upcoming]);
    expect(after).toMatchObject({ pastCount: 1, joined: 0 });
  });

  it('counts distinct joined identities only across displayed past cohorts, omitting an unknowable total', async () => {
    const { owner, user, organization, grant, program, cohort } = await fixture();
    const org = await organization();
    await grant(org);
    const series = await program(org);
    const older = await cohort(series);
    const newer = await cohort(series, { end_date: new Date('2026-06-11') });
    const hidden = await cohort(series, { visibility: 'private' });
    const ongoing = await cohort(series, { end_date: new Date('2026-06-12') });
    const a = await user();
    const b = await user();
    const c = await user();
    const d = await user();
    await prisma.cohort_enrollments.createMany({ data: [
      { cohort_id: older, user_id: a, status: 'joined' },
      { cohort_id: newer, user_id: a, status: 'joined' },
      { cohort_id: newer, user_id: b, status: 'joined' },
      { cohort_id: hidden, user_id: c, status: 'joined' },
      { cohort_id: ongoing, user_id: c, status: 'joined' },
      { cohort_id: newer, user_id: d, status: 'exited' }
    ] });
    const both = await getProfilePortfolio(owner, now);
    expect(both.past.map(c => c.id)).toEqual([newer, older]);
    expect(both).toMatchObject({ pastCount: 2, joined: 2 });
    await prisma.cohorts.update({ where: { id: older }, data: { visibility: 'private' } });
    expect(await getProfilePortfolio(owner, now)).toMatchObject({ pastCount: 1, joined: 2 });
    await prisma.cohort_enrollments.create({ data: { cohort_id: newer, status: 'joined', user_id: null } });
    const incomplete = await getProfilePortfolio(owner, now);
    expect(incomplete.pastCount).toBe(1);
    expect(incomplete).not.toHaveProperty('joined');
  });
});
