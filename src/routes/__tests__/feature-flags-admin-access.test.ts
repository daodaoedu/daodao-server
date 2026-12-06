import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';

let mockAccount: { id: number; is_active: boolean | null; roles: { name: string } } | null;
jest.mock('../../services/database/prisma.service', () => ({
  prisma: { users: { findUnique: jest.fn(async () => mockAccount) } }
}));
jest.mock('../../services/feature-flags.service', () => ({
  ...jest.requireActual('../../services/feature-flags.service'),
  listFeatureFlags: jest.fn(), createFeatureFlag: jest.fn(), updateFeatureFlag: jest.fn()
}));
import { createFeatureFlag, listFeatureFlags, updateFeatureFlag } from '../../services/feature-flags.service';
import { adminFeatureFlagsRouter } from '../feature-flags.routes';
import { globalErrorHandler } from '../../middleware/error.middleware';

const app = express();
app.use(express.json());
app.use('/api/v1/admin/feature-flags', adminFeatureFlagsRouter);
app.use(globalErrorHandler);
const configuration = { expectedRevision: 1, name: 'Timeline', description: '', stage: 'off', organizationIds: [] };
const saved = { revision: 1, owner: null, reviewDate: null, key: 'homeTimeline', name: configuration.name, description: configuration.description, organizationIds: configuration.organizationIds, stage: 'off' as const, updatedAt: '2026-12-05T00:00:00.000Z' };
const token = (isTemp = false): string => jwt.sign(
  { id: 7, isTemp, is_active: true }, process.env.JWT_SECRET ?? 'test-secret-key-for-testing'
);
const calls = (): number => jest.mocked(listFeatureFlags).mock.calls.length
  + jest.mocked(createFeatureFlag).mock.calls.length + jest.mocked(updateFeatureFlag).mock.calls.length;

describe('feature administration checks current account eligibility with a real signed token', () => {
  const send = (method: 'get' | 'post' | 'patch', credential?: string): request.Test => {
    const req = request(app)[method]('/api/v1/admin/feature-flags' + (method === 'patch' ? '/homeTimeline' : ''));
    if (credential) req.set('Authorization', `Bearer ${credential}`);
    if (method === 'post') req.send({ key: 'newFeature', name: 'New', description: '' });
    else if (method === 'patch') req.send(configuration);
    return req;
  };
  beforeEach(() => {
    jest.clearAllMocks();
    mockAccount = { id: 7, is_active: true, roles: { name: 'Admin' } };
    jest.mocked(listFeatureFlags).mockResolvedValue([saved]);
    jest.mocked(createFeatureFlag).mockResolvedValue({ ...saved, key: 'newFeature' });
    jest.mocked(updateFeatureFlag).mockResolvedValue(saved);
  });
  test.each(['get', 'post', 'patch'] as const)('revokes %s after deactivation without replacing the token', async method => {
    const credential = token();
    await send(method, credential).expect(method === 'post' ? 201 : 200);
    const before = calls();
    if (!mockAccount) throw new Error('Missing test account');
    mockAccount.is_active = false;
    const response = await send(method, credential).expect(403);
    expect(response.body.success).toBe(false);
    expect(response.body.data).toBeNull();
    expect(calls()).toBe(before);
    mockAccount.is_active = true;
    await send(method, credential).expect(method === 'post' ? 201 : 200);
  });
  test.each(['get', 'post', 'patch'] as const)('denies %s when account status is unknown', async method => {
    if (!mockAccount) throw new Error('Missing test account');
    mockAccount.is_active = null;
    await send(method, token()).expect(403);
    expect(calls()).toBe(0);
  });
  test.each(['get', 'post', 'patch'] as const)('denies %s after deletion or admin-role removal', async method => {
    const credential = token();
    mockAccount = null;
    await send(method, credential).expect(403);
    mockAccount = { id: 7, is_active: true, roles: { name: 'User' } };
    await send(method, credential).expect(403);
    expect(calls()).toBe(0);
  });
  it('still rejects missing, invalid and temporary credentials', async () => {
    await send('get').expect(401);
    await send('get', 'invalid').expect(401);
    await send('get', token(true)).expect(403);
    expect(calls()).toBe(0);
  });
});
