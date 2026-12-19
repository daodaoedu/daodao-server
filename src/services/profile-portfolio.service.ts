import { Prisma } from '../../generated/prisma';
import { ACTIVE_PROGRAM_WHERE } from '../constants/archive-state';
import { COHORT_VISIBILITY } from '../constants/cohort-visibility';
import { PROGRAM_KINDS } from '../constants/program-kind';
import { day, deriveRunStatus } from './cohort-run-state';
import { prisma } from './database/prisma.service';

interface PortfolioEvent {
  id: number;
  title: string;
  start: string;
  end: string;
  description?: string;
  format?: string;
}

interface ProfilePortfolio {
  partner: boolean;
  recent: PortfolioEvent[];
  past: PortfolioEvent[];
  pastCount?: number;
  joined?: number;
}

/** Public badge and service editing both require a current grant in an active organization. */
const partnerMembershipWhere = (userId: number): Prisma.organization_membersWhereInput => ({
  user_id: userId,
  organization: { status: 'active' }
});

/** Check the actor in the caller's write transaction when provided. */
export async function hasProfilePartnerAccess(
  userId: number,
  db: Pick<Prisma.TransactionClient, 'organization_members'> = prisma
): Promise<boolean> {
  const grant = await db.organization_members.findFirst({
    where: partnerMembershipWhere(userId),
    select: { id: true }
  });
  return grant !== null;
}

/** Count in PostgreSQL so no enrollee identifiers leave the database. A missing joined
 * identity makes the cross-cohort distinct count unknowable, unlike zero joined rows. */
async function countParticipants(db: Prisma.TransactionClient, ids: number[]): Promise<number | null> {
  const [result] = await db.$queryRaw<{ joined: number | null }[]>`
    SELECT CASE WHEN COUNT(*) = COUNT(user_id) THEN COUNT(DISTINCT user_id)::int END AS joined
    FROM cohort_enrollments
    WHERE status = 'joined' AND cohort_id IN (${Prisma.join(ids)})
  `;
  return result.joined;
}

/** Use one snapshot for grants, public activity details, and counts. Unlike discovery,
 * portfolio statistics cover all public past cohorts, including those beyond its limit. */
export async function getProfilePortfolio(userId: number, now = new Date()): Promise<ProfilePortfolio> {
  return prisma.$transaction(async tx => {
    const grants = await tx.organization_members.findMany({
      where: partnerMembershipWhere(userId),
      select: { organization_id: true }
    });
    const result: ProfilePortfolio = { partner: grants.length > 0, recent: [], past: [] };
    if (!result.partner) return result;

    const rows = await tx.cohorts.findMany({
      where: {
        status: 'published',
        visibility: COHORT_VISIBILITY.PUBLIC,
        archived_at: null,
        deleted_at: null,
        program: {
          ...ACTIVE_PROGRAM_WHERE,
          kind: PROGRAM_KINDS.LIGHTHOUSE,
          organization_id: { in: grants.map(grant => grant.organization_id) }
        }
      },
      select: {
        id: true, display_name: true, start_date: true, end_date: true, tagline: true,
        interaction_modes: true, program: { select: { description: true } }
      },
      orderBy: [{ start_date: 'asc' }, { id: 'asc' }]
    });
    for (const row of rows) {
      const description = row.tagline?.trim() || row.program.description?.trim();
      const event: PortfolioEvent = {
        id: row.id,
        title: row.display_name,
        start: day(row.start_date),
        end: day(row.end_date),
        ...(description && { description }),
        ...(row.interaction_modes.length > 0 && { format: row.interaction_modes.join(',') })
      };
      if (deriveRunStatus(row.start_date, row.end_date, now) === 'ended') result.past.push(event);
      else result.recent.push(event);
    }

    if (result.past.length) {
      result.past.sort((a, b) => b.end.localeCompare(a.end));
      result.pastCount = result.past.length;
      const joined = await countParticipants(tx, result.past.map(event => event.id));
      if (joined !== null) result.joined = joined;
    }
    return result;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}
