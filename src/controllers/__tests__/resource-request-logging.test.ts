/**
 * Regression（daodaoedu/daodao-server#192）：建立／更新資源時，controller 用 console.log 把
 * 整個 req.user（JWT 內容：email、roles、permissions）與 request body 印到 stdout，
 * 進了正式環境的 log 系統。這裡走真的 Express 路由，確認 stdout 不再出現這些資料。
 */
import express from 'express';
import request from 'supertest';

jest.mock('../../services/database/prisma.service', () => ({ prisma: {} }));
jest.mock('../../services/tag.service', () => ({}));
jest.mock('../../services/view-tracking.service', () => ({ recordView: jest.fn() }));
jest.mock('../../services/resource.service', () => ({
  createResource: jest.fn().mockResolvedValue({ success: true, data: { id: 'r-1' } }),
  updateResource: jest.fn().mockResolvedValue({ success: true, data: { id: 'r-1' } }),
}));
// Shape validation is not under test; pass request data through unchanged.
jest.mock('../../validators/resource.validator', () => new Proxy({}, { get: () => (x: unknown) => x }));

import { createResource, updateResource } from '../resource.controller';
import { globalErrorHandler } from '../../middleware/error.middleware';

const SECRET_MARKER = 'private-note-7f3a';
const user = {
  id: 42,
  _id: 'user-ext-42',
  email: 'owner@example.test',
  roles: ['admin'],
  permissions: ['users:delete'],
};

const app = express();
app.use(express.json());
app.use((req, _res, next) => { (req as unknown as { user: typeof user }).user = user; next(); });
app.post('/resources', createResource);
app.patch('/resources/:resourceId', updateResource);
app.use(globalErrorHandler);

const stdout: string[] = [];
const spies: jest.SpyInstance[] = [];

beforeEach(() => {
  stdout.length = 0;
  for (const method of ['log', 'info', 'debug'] as const) {
    spies.push(jest.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      stdout.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    }));
  }
});

afterEach(() => spies.splice(0).forEach((s) => s.mockRestore()));

const expectNothingSensitiveLogged = (): void => {
  const printed = stdout.join('\n');
  expect(printed).not.toContain(user.email);
  expect(printed).not.toContain('users:delete');
  expect(printed).not.toContain(SECRET_MARKER);
};

describe('resource requests do not print the caller or body to stdout', () => {
  it('creating a resource', async () => {
    await request(app).post('/resources').send({ title: 'Notes', description: SECRET_MARKER }).expect(201);
    expectNothingSensitiveLogged();
  });

  it('updating a resource', async () => {
    await request(app).patch('/resources/r-1').send({ description: SECRET_MARKER }).expect(200);
    expectNothingSensitiveLogged();
  });

  it('rejecting an anonymous update without echoing its body', async () => {
    const anonymous = express();
    anonymous.use(express.json());
    anonymous.patch('/resources/:resourceId', updateResource);
    anonymous.use(globalErrorHandler);

    await request(anonymous).patch('/resources/r-1').send({ description: SECRET_MARKER }).expect(401);
    expect(stdout.join('\n')).not.toContain(SECRET_MARKER);
  });
});
