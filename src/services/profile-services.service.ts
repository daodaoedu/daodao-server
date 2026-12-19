import { BadRequestError, ForbiddenError } from '../middleware/error.middleware';
import { servicesSchema } from '../validators/profile-services.validator';
import { prisma } from './database/prisma.service';
import { hasProfilePartnerAccess } from './profile-portfolio.service';

type ProfileServices = ReturnType<typeof servicesSchema.parse>;

/** Never expose retained service data after the profile loses its last active organization. */
export async function readProfileServices(userId: number): Promise<ProfileServices> {
  return prisma.$transaction(async tx => {
    if (!await hasProfilePartnerAccess(userId, tx)) return [];
    const row = await tx.profile_services.findUnique({
      where: { user_id: userId },
      select: { services: true }
    });
    return row ? servicesSchema.parse(row.services) : [];
  }, { isolationLevel: 'RepeatableRead' });
}

/** The controller supplies the authenticated account ID, never a client-selected profile. */
export async function replaceProfileServices(userId: number, services: unknown): Promise<ProfileServices> {
  const parsed = servicesSchema.safeParse(services);
  if (!parsed.success) throw new BadRequestError('請填寫服務名稱及簡介');

  return prisma.$transaction(async tx => {
    if (!await hasProfilePartnerAccess(userId, tx)) {
      throw new ForbiddenError('僅燈塔夥伴可修改服務');
    }
    await tx.profile_services.upsert({
      where: { user_id: userId },
      create: { user_id: userId, services: parsed.data },
      update: { services: parsed.data }
    });
    return parsed.data;
  }, { isolationLevel: 'Serializable' });
}
