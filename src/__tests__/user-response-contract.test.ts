/** HTTP response contracts for user routes: PII sanitization, schema compliance, field leakage. */
import '../config/openapi-registry';
import express, { type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';
import { globalErrorHandler } from '../middleware/error.middleware';
import { publicUserSuccessResponseSchema, usersListResponseSchema, userSuccessResponseSchema } from '../validators/user.validators';

const sensitiveEmail = 'private@secret-domain.com';
const sensitivePassword = 'hashed_$2b$10_secret_password_hash';
const sensitiveBirthDay = '1990-05-15';
const sensitiveReferralSource = 'secret_campaign_2026';
const internalDbId = 99887766;

const mockUser = {
  id: 'test-uuid-001',
  name: '測試用戶',
  email: sensitiveEmail,
  photoURL: 'https://example.com/photo.jpg',
  gender: 'male' as const,
  birthDay: sensitiveBirthDay,
  educationStage: 'university' as const,
  isOpenLocation: true,
  isOpenProfile: true,
  isSubscribeEmail: true,
  location: 'taipei_city',
  locationNameZh: '台北市, 台灣',
  locationNameEn: 'Taipei City, Taiwan',
  selfIntroduction: '自我介紹',
  share: null,
  wantToDoList: ['學習'],
  tagList: ['React'],
  interestList: ['程式設計'],
  preferences: null,
  role: 2,
  positionList: ['normal_student'],
  basicInfo: { selfIntroduction: '自我介紹', shareList: null, wantToDoList: ['學習'] },
  contactList: {
    email: sensitiveEmail, photoURL: null, isSubscribeEmail: true,
    instagram: null, discord: 'legacy-discord', line: 'legacy-line', facebook: 'legacy-facebook',
    threads: null, x: 'https://x.com/testuser', linkedin: null, website: null, github: null
  },
  customId: 'testuser',
  customIdVerified: true,
  customIdCreatedAt: '2024-01-15T10:30:00.000Z',
  professionalField: ['technology_ict'],
  personalSlogan: null,
  professionalTitle: '職涯諮詢師',
  hideConnectionsCount: true,
  isEmailPublic: false,
  contactEmail: 'custom@example.test',
  referralSource: sensitiveReferralSource,
  lastLoginAt: '2024-01-20T08:30:00.000Z',
  lastActiveAt: '2024-01-20T14:25:00.000Z',
  loginCount: 42,
  profileViews: 128,
  latestQuizResult: null,
  createdDate: '2024-01-15T10:30:00.000Z',
  updatedDate: '2024-01-20T14:25:00.000Z'
};

const paginatedResult = {
  success: true as const,
  data: [mockUser],
  pagination: {
    currentPage: 1, totalPages: 1, totalItems: 1,
    itemsPerPage: 10, hasNext: false, hasPrev: false
  },
  timestamp: new Date().toISOString()
};

const successResult = {
  success: true as const,
  data: mockUser,
  timestamp: new Date().toISOString()
};

const service = {
  getAllUsers: jest.fn().mockResolvedValue(paginatedResult),
  getMe: jest.fn().mockResolvedValue(successResult),
  getOneUser: jest.fn().mockResolvedValue(successResult),
  getUserByCustomId: jest.fn().mockResolvedValue(successResult),
  createUser: jest.fn(),
  updateUser: jest.fn(),
  updateUserWithAvatar: jest.fn(),
  deleteUser: jest.fn(),
  requestPasswordReset: jest.fn(),
  getLoginHistory: jest.fn(),
  getActivityStats: jest.fn()
};

jest.mock('../services/user.service', () => ({
  userService: service,
  getCommonCirclesCount: jest.fn().mockResolvedValue(0),
  getUserConnectionsCount: jest.fn().mockResolvedValue(0)
}));
const findProfile = jest.fn();
jest.mock('../services/profile-portfolio.service', () => ({
  getProfilePortfolio: jest.fn().mockResolvedValue({ partner: false, recent: [], past: [] })
}));

jest.mock('../services/database/prisma.service', () => ({
  prisma: { users: { findFirst: findProfile } }
}));

jest.mock('../services/practice.service', () => ({
  getRecentPracticeCount: jest.fn().mockResolvedValue(0)
}));
jest.mock('../services/auth/permission.service', () => ({
  permissionService: { isAdmin: jest.fn().mockResolvedValue(false) }
}));
jest.mock('../middleware/auth', () => ({
  authenticate: (req: Request, _res: Response, next: NextFunction): void => {
    req.user = { id: 42, _id: 'test-uuid-001' } as Request['user']; next();
  },
  optionalAuth: (req: Request, _res: Response, next: NextFunction): void => {
    req.user = { id: 42, _id: 'test-uuid-001' } as Request['user']; next();
  }
}));
jest.mock('../middleware/permission.middleware', () => ({
  canUpdateUser: () => (_req: Request, _res: Response, next: NextFunction): void => next(),
  requireAdmin: (_req: Request, _res: Response, next: NextFunction): void => next()
}));
jest.mock('../services/user-island.service', () => ({
  getUserIslandData: jest.fn().mockResolvedValue(null)
}));
import router from '../routes/user.routes';
import { permissionService } from '../services/auth/permission.service';

const app = express();
app.use(express.json());
app.use('/api/v1/users', router);
app.use(globalErrorHandler);

beforeEach(() => {
  jest.clearAllMocks();
  service.getAllUsers.mockResolvedValue(structuredClone(paginatedResult));
  service.getMe.mockResolvedValue(structuredClone(successResult));
  service.getOneUser.mockResolvedValue(structuredClone(successResult));
  service.getUserByCustomId.mockResolvedValue(structuredClone(successResult));
  (permissionService.isAdmin as jest.Mock).mockResolvedValue(false);
});

describe('user list PII sanitization (GET /users)', () => {
  it('strips email, loginCount, lastLoginAt, lastActiveAt, profileViews and referralSource for non-admin', async () => {
    const res = await request(app).get('/api/v1/users').expect(200);
    const user = res.body.data[0];
    expect(user.email).toBeNull();
    expect(user.isSubscribeEmail).toBe(false);
    expect(user.loginCount).toBe(0);
    expect(user.lastLoginAt).toBeNull();
    expect(user.lastActiveAt).toBeNull();
    expect(user.profileViews).toBe(0);
    expect(user.referralSource).toBeNull();
    expect(user.contactList.email).toBeNull();
    expect(user.contactList.isSubscribeEmail).toBeNull();
  });

  it('does not leak PII sentinel strings anywhere in the non-admin list response', async () => {
    const res = await request(app).get('/api/v1/users').expect(200);
    expect(res.text).not.toContain(sensitiveEmail);
    expect(res.text).not.toContain(sensitiveReferralSource);
  });

  it('strips birthDay from non-admin user list', async () => {
    const res = await request(app).get('/api/v1/users').expect(200);
    const user = res.body.data[0];
    expect(user.birthDay).toBeNull();
    expect(res.text).not.toContain(sensitiveBirthDay);
  });

  it('validates the user list response envelope against paginatedApiResponseSchema', async () => {
    const res = await request(app).get('/api/v1/users').expect(200);
    expect(res.body.success).toBe(true);
    expect(res.body.pagination).toEqual(expect.objectContaining({
      currentPage: 1, totalPages: 1, totalItems: 1,
      itemsPerPage: 10, hasNext: false, hasPrev: false
    }));
    expect(res.body.timestamp).toBeDefined();
    expect(() => usersListResponseSchema.parse(res.body)).not.toThrow();
  });

  it('returns full PII for admin users', async () => {
    (permissionService.isAdmin as jest.Mock).mockResolvedValue(true);
    const res = await request(app).get('/api/v1/users').expect(200);
    const user = res.body.data[0];
    expect(user.email).toBe(sensitiveEmail);
    expect(user.loginCount).toBe(42);
    expect(user.profileViews).toBe(128);
    expect(user.referralSource).toBe(sensitiveReferralSource);
    expect(user.contactList.email).toBe(sensitiveEmail);
  });
});

describe('authenticated self-view (GET /users/me)', () => {
  it('returns full user profile with all fields for the authenticated user', async () => {
    const res = await request(app).get('/api/v1/users/me').expect(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.id).toBe('test-uuid-001');
    expect(res.body.data.email).toBe(sensitiveEmail);
    expect(res.body.data.loginCount).toBe(42);
    expect(res.body.data.hideConnectionsCount).toBe(true);
    expect(res.body.data.isEmailPublic).toBe(false);
    expect(res.body.data.contactEmail).toBe('custom@example.test');
    expect(res.body.data.contactList).toMatchObject({
      facebook: 'legacy-facebook',
      discord: 'legacy-discord',
      line: 'legacy-line'
    });
    expect(() => userSuccessResponseSchema.parse(res.body)).not.toThrow();
  });

  it('returns 200 with null data when user record does not exist', async () => {
    service.getMe.mockResolvedValue(null);
    const res = await request(app).get('/api/v1/users/me').expect(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toBeNull();
  });
});

describe('public profile (GET /users/:id)', () => {
  it('validates the single-user response against publicUserSuccessResponseSchema', async () => {
    const res = await request(app).get('/api/v1/users/123e4567-e89b-12d3-a456-426614174000').expect(200);
    expect(() => publicUserSuccessResponseSchema.parse(res.body)).not.toThrow();
    expect(res.body.data.id).toBe('test-uuid-001');
    expect(res.text).not.toContain(sensitiveEmail);
  });

  it('returns 404 for a nonexistent user', async () => {
    service.getOneUser.mockResolvedValue(null);
    const res = await request(app).get('/api/v1/users/123e4567-e89b-12d3-a456-426614174000').expect(404);
    expect(res.body.success).toBe(false);
  });

  it('rejects non-UUID path parameters', async () => {
    const res = await request(app).get('/api/v1/users/not-a-uuid').expect(400);
    expect(res.body.success).toBe(false);
    expect(service.getOneUser).not.toHaveBeenCalled();
  });
});

describe('public contact data', () => {
  it('hides private cities on list, UUID and custom ID reads without changing owner settings', async () => {
    const hidden = { ...mockUser, isOpenLocation: false };
    service.getAllUsers.mockResolvedValue({ ...paginatedResult, data: [hidden] });
    service.getOneUser.mockResolvedValue({ ...successResult, data: hidden });
    service.getUserByCustomId.mockResolvedValue({ ...successResult, data: hidden });
    for (const url of ['/api/v1/users', '/api/v1/users/123e4567-e89b-12d3-a456-426614174000', '/api/v1/users/custom-id/testuser']) {
      const res = await request(app).get(url).expect(200);
      const user = Array.isArray(res.body.data) ? res.body.data[0] : res.body.data;
      expect(user).toMatchObject({ location: null, locationNameZh: null, locationNameEn: null });
    }
    expect(hidden.location).toBe('taipei_city');
  });

  it.each([
    ['/api/v1/users', true],
    ['/api/v1/users/123e4567-e89b-12d3-a456-426614174000', false],
    ['/api/v1/users/custom-id/testuser', false]
  ])('omits legacy social keys from %s', async (path, isList) => {
    const res = await request(app).get(path).expect(200);
    const user = isList ? res.body.data[0] : res.body.data;
    expect(user).not.toHaveProperty('isEmailPublic');
    expect(user).not.toHaveProperty('contactEmail');
    const contactList = user.contactList;
    expect(contactList).not.toHaveProperty('facebook');
    expect(contactList).not.toHaveProperty('discord');
    expect(contactList).not.toHaveProperty('line');
    expect(contactList.x).toBe('https://x.com/testuser');
    expect(res.text).not.toContain(sensitiveEmail);
  });
});

describe('profile email settings', () => {
  it.each(['', 'custom@example.test', undefined])('preserves multipart contactEmail %p', async contactEmail => {
    service.updateUserWithAvatar.mockResolvedValueOnce(successResult);
    const put = request(app).put('/api/v1/users/me').field('isEmailPublic', 'true');
    if (contactEmail !== undefined) put.field('contactEmail', contactEmail);
    const res = await put.expect(200);
    const [, update] = service.updateUserWithAvatar.mock.calls[0];
    expect(update.isEmailPublic).toBe(true);
    if (contactEmail === undefined) expect(update).not.toHaveProperty('contactEmail');
    else expect(update.contactEmail).toBe(contactEmail);
    expect(res.body.data.contactEmail).toBe('custom@example.test');
  });

  it.each([
    { contactEmail: 'not-an-address' },
    { contactEmail: null },
    { contactList: { x: 'not-a-url' } }
  ])('rejects invalid input before writing %j', async body => {
    await request(app).put('/api/v1/users/me').send(body).expect(400);
    expect(service.updateUserWithAvatar).not.toHaveBeenCalled();
  });

  it('does not reveal private settings when an authorized editor updates another account', async () => {
    service.updateUser.mockResolvedValueOnce(successResult);
    const res = await request(app).put('/api/v1/users/123e4567-e89b-12d3-a456-426614174000')
      .send({ name: '測試用戶' }).expect(200);
    expect(res.body.data.name).toBe('測試用戶');
    expect(res.body.data).not.toHaveProperty('contactEmail');
    expect(res.body.data).not.toHaveProperty('isEmailPublic');
    expect(res.text).not.toContain(sensitiveEmail);
  });

  it.each([{ contactEmail: 'other@example.test' }, { isEmailPublic: true }])(
    'rejects changes to another user’s settings %j', async body => {
      await request(app).put('/api/v1/users/123e4567-e89b-12d3-a456-426614174000').send(body).expect(403);
      expect(service.updateUser).not.toHaveBeenCalled();
    }
  );
});

describe('public profile email visibility', () => {
  const custom = 'custom@example.test';
  const original = 'original@example.test';
  it.each([
    [false, true, true, custom, original, 'private', null],
    [undefined, true, true, custom, original, 'private', null],
    [true, true, true, custom, original, 'available', custom],
    [true, false, true, custom, original, 'private', null],
    [true, true, false, custom, original, 'private', null],
    [true, true, true, null, original, 'available', original],
    [true, true, true, null, null, 'empty', null],
    [true, true, true, '', original, 'empty', null],
    [true, true, true, 'malformed', original, 'empty', null]
  ])('returns only an opted-in address (%s, %s, %s, %s, %s)', async (
    isEmailPublic, isOpenProfile, isActive, contactEmail, registrationEmail, status, expected
  ) => {
    findProfile.mockResolvedValueOnce({
      id: 24,
      external_id: 'test-uuid-001',
      is_email_public: isEmailPublic,
      is_open_profile: isOpenProfile,
      is_active: isActive,
      google_registration_email: registrationEmail,
      contact_email: contactEmail,
      verified_login_email: sensitiveEmail,
      contacts: { email: sensitiveEmail, google_id: 'google-id', fb: 'legacy', discord: 'legacy', line: 'legacy' }
    });

    const res = await request(app).get('/api/v1/users/profile/testuser').expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.data.publicEmail).toBe(expected);
    expect(res.body.data.publicEmailStatus).toBe(status);
    expect(res.body.data.contactList).not.toHaveProperty('email');
    expect(res.body.data).not.toHaveProperty('isEmailPublic');
    expect(res.body.data).not.toHaveProperty('contactEmail');
    expect(res.body.data).not.toHaveProperty('googleRegistrationEmail');
    expect(res.text).not.toContain('legacy');
    expect(res.text).not.toContain(sensitiveEmail);
    if (expected !== original) expect(res.text).not.toContain(original);
    if (expected !== custom) expect(res.text).not.toContain(custom);
  });
});

describe('field leakage prevention', () => {
  it('never exposes password hash sentinel in any user response', async () => {
    // The service should never include password, but verify end-to-end.
    const userWithPassword = { ...mockUser, password: sensitivePassword, password_hash: sensitivePassword };
    service.getAllUsers.mockResolvedValue({
      ...paginatedResult,
      data: [userWithPassword]
    });
    const res = await request(app).get('/api/v1/users').expect(200);
    expect(res.text).not.toContain(sensitivePassword);
    expect(res.body.data[0]).not.toHaveProperty('password');
    expect(res.body.data[0]).not.toHaveProperty('password_hash');
  });

  it('never exposes internal numeric database ID', async () => {
    const userWithInternalId = { ...mockUser, internalId: internalDbId };
    service.getMe.mockResolvedValue({ success: true as const, data: userWithInternalId, timestamp: new Date().toISOString() });
    const res = await request(app).get('/api/v1/users/me').expect(200);
    expect(res.text).not.toContain(String(internalDbId));
    expect(res.body.data).not.toHaveProperty('internalId');
  });
});
