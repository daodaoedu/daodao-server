/**
 * Regression（daodaoedu/daodao-server#342）：同一 Apple 身分連點登入時，
 * 兩個請求都通過「查無暫存用戶」後同時建立，輸的那個撞唯一鍵（P2002）原本直接變 500。
 * 比照 Google 版（e384c49）：依穩定的 Apple ID 重讀勝出的帳號，不依 email 登入他人帳號。
 */
import { Prisma, temp_users } from '../../../../generated/prisma';
import { prismaMock } from '@tests/utils/prisma-mock';
import { ConflictError } from '../../../middleware/error.middleware';

jest.mock('../../database/prisma.service', () => ({ prisma: prismaMock }));
jest.mock('../../user.service', () => ({ userService: {} }));
jest.mock('../../jwt.service', () => ({ jwtService: {} }));
jest.mock('../../logging/logger.service', () => ({ loggerService: {} }));
jest.mock('../../email/welcome-email.service', () => ({ sendWelcomeEmailInBackground: jest.fn() }));

import { findOrCreateTempUserFromApple } from '../auth.service';

const profile = { appleId: 'apple-owner', email: 'owner@example.test', name: 'Original Name' };
const existing: temp_users = {
  id: 51, google_id: null, email: profile.email, name: profile.name,
  photo_url: null, apple_id: profile.appleId, verified_login_email: null,
  google_registration_email: null,
  created_date: new Date('2026-01-01'), updated_date: new Date('2026-01-01'),
  expires_at: new Date('2026-01-31')
};
const collision = (meta: Record<string, unknown> = { target: ['apple_id'] }): Prisma.PrismaClientKnownRequestError =>
  new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: '6.16.2', meta });

describe('Apple temporary identity collision recovery', () => {
  it('returns the winning identity after a concurrent insert hits the apple_id unique key', async () => {
    prismaMock.temp_users.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(existing);
    prismaMock.temp_users.create.mockRejectedValueOnce(collision());
    const response = await findOrCreateTempUserFromApple(profile);
    expect(response.data).toEqual(existing);
  });

  it('returns the winning identity when the racing insert reports the email unique key', async () => {
    prismaMock.temp_users.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(existing);
    prismaMock.temp_users.create.mockRejectedValueOnce(collision({ target: ['email'] }));
    const response = await findOrCreateTempUserFromApple(profile);
    expect(response.data).toEqual(existing);
  });

  it('returns the same identity when another login wins between the two lookups', async () => {
    prismaMock.temp_users.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(existing);
    const response = await findOrCreateTempUserFromApple(profile);
    expect(response.data).toEqual(existing);
    expect(prismaMock.temp_users.create).not.toHaveBeenCalled();
    expect(prismaMock.temp_users.update).not.toHaveBeenCalled();
  });

  it('maps a competing different Apple identity with the same email to a domain conflict', async () => {
    prismaMock.temp_users.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...existing, apple_id: 'other-apple-owner' });
    prismaMock.temp_users.create.mockRejectedValueOnce(collision({ target: ['email'] }));
    await expect(findOrCreateTempUserFromApple(profile)).rejects.toBeInstanceOf(ConflictError);
  });

  it('still rejects an email already owned by a different Apple identity', async () => {
    prismaMock.temp_users.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...existing, apple_id: 'other-apple-owner' });
    await expect(findOrCreateTempUserFromApple(profile)).rejects.toBeInstanceOf(ConflictError);
    expect(prismaMock.temp_users.create).not.toHaveBeenCalled();
  });

  it.each([
    { target: ['id'] },
    { target: ['apple_id', 'email'] },
    { target: [] },
    {}
  ])('does not suppress an unrelated or unrecognized unique constraint (%p)', async (meta) => {
    prismaMock.temp_users.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(existing);
    const failure = collision(meta);
    prismaMock.temp_users.create.mockRejectedValueOnce(failure);
    await expect(findOrCreateTempUserFromApple(profile)).rejects.toBe(failure);
  });

  it('preserves an unexplained unique failure instead of reporting an email conflict', async () => {
    prismaMock.temp_users.findFirst.mockResolvedValue(null);
    const failure = collision();
    prismaMock.temp_users.create.mockRejectedValueOnce(failure);
    await expect(findOrCreateTempUserFromApple(profile)).rejects.toBe(failure);
  });

  it.each([
    new Error('connection unavailable'),
    new Prisma.PrismaClientKnownRequestError('Foreign key failed', { code: 'P2003', clientVersion: '6.16.2' })
  ])('propagates failures that are not a Prisma unique collision (%p)', async (failure) => {
    prismaMock.temp_users.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    prismaMock.temp_users.create.mockRejectedValueOnce(failure);
    await expect(findOrCreateTempUserFromApple(profile)).rejects.toBe(failure);
  });

  it('creates a new identity when none exists', async () => {
    prismaMock.temp_users.findFirst.mockResolvedValue(null);
    prismaMock.temp_users.create.mockResolvedValueOnce(existing);
    const response = await findOrCreateTempUserFromApple(profile);
    expect(response.data).toEqual(existing);
  });
});
