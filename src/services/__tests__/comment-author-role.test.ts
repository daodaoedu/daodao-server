import { prismaMock } from '../../../tests/utils/prisma-mock';

jest.mock('../database/prisma.service', () => ({ prisma: prismaMock }));

import { resolveCommentAuthorRole, toAuthorRoleView } from '../comment-author-role';

const lighthousePractice = { cohorts: { program: { kind: 'lighthouse', organization_id: 5, organization: { status: 'active' } } } };

describe('resolveCommentAuthorRole (daodao#576 FR-008)', () => {
  it('an organization member commenting on a participant lighthouse practice is coach', async () => {
    prismaMock.practices.findUnique.mockResolvedValue(lighthousePractice as never);
    prismaMock.organization_members.findFirst.mockResolvedValue({ id: 1 } as never);
    await expect(resolveCommentAuthorRole(prismaMock, { targetType: 'practice', targetInternalId: 31, userId: 42 })).resolves.toBe('coach');
    expect(prismaMock.organization_members.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { organization_id: 5, user_id: 42 } }));
  });

  it('the participant commenting on their own lighthouse practice is participant', async () => {
    prismaMock.practices.findUnique.mockResolvedValue(lighthousePractice as never);
    prismaMock.organization_members.findFirst.mockResolvedValue(null);
    await expect(resolveCommentAuthorRole(prismaMock, { targetType: 'practice', targetInternalId: 31, userId: 77 })).resolves.toBe('participant');
  });

  it('a check-in comment resolves through the check-in practice', async () => {
    prismaMock.practice_checkins.findUnique.mockResolvedValue({ practice_id: 31 } as never);
    prismaMock.practices.findUnique.mockResolvedValue(lighthousePractice as never);
    prismaMock.organization_members.findFirst.mockResolvedValue({ id: 1 } as never);
    await expect(resolveCommentAuthorRole(prismaMock, { targetType: 'checkin', targetInternalId: 9, userId: 42 })).resolves.toBe('coach');
    expect(prismaMock.practices.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 31 } }));
  });

  it('a non-lighthouse practice is participant even for an organization member', async () => {
    prismaMock.practices.findUnique.mockResolvedValue({ cohorts: null } as never);
    prismaMock.organization_members.findFirst.mockResolvedValue({ id: 1 } as never);
    await expect(resolveCommentAuthorRole(prismaMock, { targetType: 'practice', targetInternalId: 31, userId: 42 })).resolves.toBe('participant');
  });

  it('a suspended organization does not make the author a coach', async () => {
    prismaMock.practices.findUnique.mockResolvedValue({ cohorts: { program: { kind: 'lighthouse', organization_id: 5, organization: { status: 'suspended' } } } } as never);
    prismaMock.organization_members.findFirst.mockResolvedValue({ id: 1 } as never);
    await expect(resolveCommentAuthorRole(prismaMock, { targetType: 'practice', targetInternalId: 31, userId: 42 })).resolves.toBe('participant');
  });

  it('other target types are not recorded (null)', async () => {
    await expect(resolveCommentAuthorRole(prismaMock, { targetType: 'resource', targetInternalId: 1, userId: 42 })).resolves.toBeNull();
  });
});

describe('toAuthorRoleView', () => {
  it('reads NULL as unknown instead of inferring from current membership', () => {
    expect(toAuthorRoleView(null)).toBe('unknown');
    expect(toAuthorRoleView('coach')).toBe('coach');
    expect(toAuthorRoleView('participant')).toBe('participant');
  });
});
