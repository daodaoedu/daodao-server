/**
 * Regression（daodaoedu/daodao-server#692）：isAdmin 與 isSuperAdmin 對超管角色字串的判斷必須一致。
 * 原本 isAdmin 接受 superadmin／super_admin，isSuperAdmin 只接受 superadmin，
 * 同一個人在兩個檢查得到不同答案。DB roles.name 目前為 User／Participant／Mentor／Admin／SuperAdmin。
 */
import { prismaMock } from '@tests/utils/prisma-mock';

jest.mock('../../database/prisma.service', () => ({ prisma: prismaMock }));

import { PermissionService } from '../permission.service';

const service = new PermissionService();

const givenRole = (name: string | null): void => {
  prismaMock.users.findUnique.mockResolvedValue(
    (name === null ? { id: 1, roles: null } : { id: 1, roles: { id: 9, name } }) as never
  );
};

describe('PermissionService admin role checks agree', () => {
  beforeEach(() => jest.resetAllMocks());

  it.each(['User', 'Participant', 'Mentor', 'Guest', 'moderator', 'superadmins', 'not_admin'])(
    'regular role %s is neither admin nor super admin',
    async (name) => {
      givenRole(name);
      await expect(service.isAdmin(1)).resolves.toBe(false);
      await expect(service.isSuperAdmin(1)).resolves.toBe(false);
    }
  );

  it('a user without a role is neither admin nor super admin', async () => {
    givenRole(null);
    await expect(service.isAdmin(1)).resolves.toBe(false);
    await expect(service.isSuperAdmin(1)).resolves.toBe(false);
  });

  it.each(['SuperAdmin', 'superadmin', 'super_admin', 'SUPER_ADMIN'])(
    'super admin role %s is both admin and super admin',
    async (name) => {
      givenRole(name);
      await expect(service.isAdmin(1)).resolves.toBe(true);
      await expect(service.isSuperAdmin(1)).resolves.toBe(true);
    }
  );

  it.each(['Admin', 'admin'])('admin role %s is admin but not super admin', async (name) => {
    givenRole(name);
    await expect(service.isAdmin(1)).resolves.toBe(true);
    await expect(service.isSuperAdmin(1)).resolves.toBe(false);
  });
});
