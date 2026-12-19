/** Public portfolio reads and authenticated writes, through the real route and JWT middleware. */
import '../config/openapi-registry';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { ForbiddenError, globalErrorHandler } from '../middleware/error.middleware';

const profile = jest.fn();
const activities = jest.fn();
const readServices = jest.fn();
const saveServices = jest.fn();

jest.mock('../services/database/prisma.service', () => ({
  prisma: { users: { findFirst: profile } }
}));
jest.mock('../services/user.service', () => ({
  getCommonCirclesCount: async (): Promise<number> => 3,
  getUserConnectionsCount: async (): Promise<number> => 1
}));
jest.mock('../services/practice.service', () => ({ getRecentPracticeCount: async (): Promise<number> => 2 }));
jest.mock('../services/profile-portfolio.service', () => ({ getProfilePortfolio: activities }));
jest.mock('../services/profile-services.service', () => ({
  readProfileServices: readServices, replaceProfileServices: saveServices
}));

import router from '../routes/user.routes';

const app = express();
app.use(express.json());
app.use('/api/v1/users', router);
app.use(globalErrorHandler);

const profileId = '550e8400-e29b-41d4-a716-446655440000';
const user = {
  id: 42, external_id: profileId, is_active: true, is_open_profile: true,
  is_email_public: true, contact_email: 'public@example.test',
  verified_login_email: 'hidden@example.test', google_registration_email: 'hidden@example.test',
  contacts: { email: 'hidden@example.test' }
};
const services = [{ name: '教練', description: '生涯諮詢' }];
const past = [{ id: 28, title: '讀書會', start: '2026-01-01', end: '2026-01-02' }];
const portfolio = { partner: true, past, recent: [], joined: 0, pastCount: 1, services };
const empty = { partner: false, recent: [], past: [], services: [] };
const read = '/api/v1/users/profile/testuser';
const write = '/api/v1/users/me/portfolio/services';

/** Local test session signed with the test suite secret. */
function session(id: number, isTemp = false): string {
  const _id = id === 42 ? profileId : '550e8400-e29b-41d4-a716-446655440001';
  return 'Bearer ' + jwt.sign({ id, _id, isTemp }, process.env.JWT_SECRET || '', { expiresIn: '5m' });
}

beforeEach(() => {
  jest.clearAllMocks();
  profile.mockResolvedValue(user);
  activities.mockResolvedValue({
    ...portfolio, past: [{ ...past[0], participants: [99] }], internalId: 5
  });
  readServices.mockResolvedValue(services);
});

it('returns only persisted public fields to anonymous requests (including preview), owner and another member', async () => {
  for (const [auth, circles] of [[null, null], [session(42), null], [session(43), 3], [session(43, true), null]] as const) {
    const req = request(app).get(read);
    if (auth) req.set('Authorization', auth);
    const res = await req.expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.data.portfolio).toEqual(portfolio);
    expect(res.body.data.publicEmail).toBe('public@example.test');
    expect(res.body.data.commonCirclesCount).toBe(circles);
    expect(res.text).not.toMatch(/hidden@example|contactEmail|isEmailPublic|verifiedLoginEmail|googleRegistrationEmail/);
  }
  expect(activities.mock.calls.map(([id]) => id)).toEqual([42, 42, 42, 42]);
  expect(readServices.mock.calls.map(([id]) => id)).toEqual([42, 42, 42, 42]);
});

it('never exposes owner-only content to anonymous or other sessions on a restricted profile', async () => {
  profile.mockResolvedValue({ ...user, is_open_profile: false });
  for (const auth of [null, session(43), session(42, true)]) {
    const req = request(app).get(read);
    if (auth) req.set('Authorization', auth);
    const res = await req.expect(200);
    expect(res.body.data).toMatchObject({ portfolio: empty, publicEmail: null, publicEmailStatus: 'private' });
  }
  expect(activities).not.toHaveBeenCalled();
  const owner = await request(app).get(read).set('Authorization', session(42)).expect(200);
  expect(owner.body.data.portfolio).toEqual(portfolio);
  profile.mockResolvedValue({ ...user, is_active: false });
  const inactive = await request(app).get(read).set('Authorization', session(42)).expect(200);
  expect(inactive.body.data.portfolio).toEqual(empty);
});

it('distinguishes new partner, revoked partner and missing profile', async () => {
  activities.mockResolvedValueOnce({ partner: true, recent: [], past: [] });
  readServices.mockResolvedValueOnce([]);
  expect((await request(app).get(read).expect(200)).body.data.portfolio).toEqual({ ...empty, partner: true });
  activities.mockResolvedValueOnce({ partner: false, recent: [], past: [] });
  expect((await request(app).get(read).expect(200)).body.data.portfolio).toEqual(empty);
  expect(readServices).toHaveBeenCalledTimes(1);
  profile.mockResolvedValueOnce(null);
  await request(app).get(read).expect(404);
  expect(activities).toHaveBeenCalledTimes(2);
});

it('rejects unsigned, temporary or switched sessions and malformed replacement before writing', async () => {
  const payload = { profileId, services };
  await request(app).put(write).send(payload).expect(401);
  await request(app).put(write).set('Authorization', session(42, true)).send(payload).expect(401);
  await request(app).put(write).set('Authorization', session(43)).send(payload).expect(403);
  for (const invalid of [{ services }, { ...payload, userId: 42 }, { profileId, services: [...services, { name: ' ' }] }]) {
    await request(app).put(write).set('Authorization', session(42)).send(invalid).expect(400);
  }
  expect(saveServices).not.toHaveBeenCalled();
});

it('replaces and removes only the current profile services, returning authorization failures', async () => {
  for (const items of [services, []]) {
    saveServices.mockResolvedValueOnce(items);
    const res = await request(app).put(write).set('Authorization', session(42))
      .send({ profileId, services: items }).expect(200);
    expect(res.body.data).toEqual({ services: items });
    expect(saveServices).toHaveBeenLastCalledWith(42, items);
  }
  saveServices.mockRejectedValueOnce(new ForbiddenError('權限已撤銷'));
  await request(app).put(write).set('Authorization', session(42)).send({ profileId, services }).expect(403);
});
