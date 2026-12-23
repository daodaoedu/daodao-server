import { randomUUID } from 'node:crypto';
import { prisma } from '../database/prisma.service';
import { readProfileServices, replaceProfileServices } from '../profile-services.service';

describe('published profile services (#795)', () => {
  const first = { name: 'Mentoring', description: 'Find a direction' };
  const second = { name: '履歷', description: '一對一修改' };
  let userId: number;
  let organizationId: number;

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL ?? '');
    if (url.hostname !== '127.0.0.1' || url.pathname !== '/daodao_test') throw new Error('Disposable local PostgreSQL only');
  });
  afterAll(() => prisma.$disconnect());

  beforeEach(async () => {
    const user = await prisma.users.create({ data: { mongo_id: randomUUID(), role_id: 1 } });
    userId = user.id;
    const organization = await prisma.organization.create({ data: { name: randomUUID() } });
    organizationId = organization.id;
    await prisma.organization_members.create({
      data: { organization_id: organizationId, user_id: userId }
    });
  });

  afterEach(async () => {
    await prisma.organization.delete({ where: { id: organizationId } });
    await prisma.users.delete({ where: { id: userId } });
  });

  it('publishes ordered replacements and permits adding a service again after clearing', async () => {
    expect(await readProfileServices(userId)).toEqual([]);
    expect(await replaceProfileServices(userId, [first])).toEqual([first]);
    expect(await readProfileServices(userId)).toEqual([first]);
    const edited = { ...first, name: 'Coaching' };
    await replaceProfileServices(userId, [second, { ...edited, name: ' Coaching ' }]);
    expect(await readProfileServices(userId)).toEqual([second, edited]);
    await replaceProfileServices(userId, []);
    expect(await readProfileServices(userId)).toEqual([]);
    await replaceProfileServices(userId, [second]);
    expect(await readProfileServices(userId)).toEqual([second]);
  });

  it('keeps the published list intact on invalid edits, suspension and revocation', async () => {
    await replaceProfileServices(userId, [first]);
    await expect(replaceProfileServices(userId, [second, { ...first, name: ' ' }]))
      .rejects.toMatchObject({ statusCode: 400 });
    expect(await readProfileServices(userId)).toEqual([first]);
    await prisma.organization.update({ where: { id: organizationId }, data: { status: 'suspended' } });
    expect(await readProfileServices(userId)).toEqual([]);
    await expect(replaceProfileServices(userId, [])).rejects.toMatchObject({ statusCode: 403 });
    await prisma.organization.update({ where: { id: organizationId }, data: { status: 'active' } });
    expect(await readProfileServices(userId)).toEqual([first]);
    await prisma.organization_members.deleteMany({ where: { user_id: userId } });
    expect(await readProfileServices(userId)).toEqual([]);
    await expect(replaceProfileServices(userId, [second])).rejects.toMatchObject({ statusCode: 403 });
  });
});
