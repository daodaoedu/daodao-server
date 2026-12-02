/**
 * Practice Service Unit Tests
 * Tests practice service business logic in isolation
 * 
 * Focus: Business logic validation, data transformation, practice operations
 * Mocks: All external dependencies (database, logger service, external services)
 */

import { prismaMock, setupTransactionMock } from '@tests/utils/prisma-mock';

// Mock external dependencies
const mockLoggerService = {
  info: jest.fn(),
  error: jest.fn(),
  warn: jest.fn()
};

jest.mock('@/services/database/prisma.service', () => ({
  prisma: prismaMock
}));

jest.mock('@/services/logging/logger.service', () => ({
  loggerService: mockLoggerService
}));

const mockCreateEvent = jest.fn().mockResolvedValue(undefined);
jest.mock('@/services/notification-event.service', () => ({
  notificationEventService: {
    createEvent: (...args: unknown[]) => mockCreateEvent(...args),
  },
}));

// Mock email queue
const mockEnqueuePracticeEmail = jest.fn().mockResolvedValue('job-id');
jest.mock('@/queues', () => ({
  enqueuePracticeEmail: mockEnqueuePracticeEmail
}));

const mockFanoutToPracticeFollowers = jest.fn().mockResolvedValue(undefined);
const mockFanoutToConnectedPartners = jest.fn().mockResolvedValue(undefined);
jest.mock('@/services/social-notification-fanout.service', () => ({
  fanoutToPracticeFollowers: (...args: unknown[]) => mockFanoutToPracticeFollowers(...args),
  fanoutToConnectedPartners: (...args: unknown[]) => mockFanoutToConnectedPartners(...args),
}));

import {
  findAll,
  findById,
  create,
  batchCreate,
  update,
  deleteFunction,
  findUserPractices,
  getUserStats,
  copyPractice
} from '@/services/practice.service';

describe('Practice Service', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setupTransactionMock();

    // Setup common mock returns
    mockLoggerService.info.mockReturnValue(undefined);
    mockLoggerService.error.mockReturnValue(undefined);
    mockLoggerService.warn.mockReturnValue(undefined);
    mockEnqueuePracticeEmail.mockResolvedValue('job-id');
    mockCreateEvent.mockResolvedValue(undefined);
    mockFanoutToPracticeFollowers.mockResolvedValue(undefined);
    mockFanoutToConnectedPartners.mockResolvedValue(undefined);
    prismaMock.follows.findMany.mockResolvedValue([] as any);
    prismaMock.connections.findMany.mockResolvedValue([] as any);
    prismaMock.entity_resources.findMany.mockResolvedValue([]);
  });

  describe('findAll', () => {
    it('should retrieve practice list successfully', async () => {
      const mockPractices = [
        {
          id: 1,
          external_id: 'practice-uuid-1',
          title: 'Test Practice',
          practice_action: '閱讀技術書籍',
          start_date: new Date('2025-01-01'),
          end_date: new Date('2025-01-14'),
          duration_days: 14,
          frequency_min_days: 4,
          frequency_max_days: 7,
          session_duration_minutes: 30,
          practice_time_periods: ['morning', 'evening'],
          status: 'active',
          has_resources: false,
          progress_percentage: 50, // Use plain number
          first_checkin_at: new Date(),
          theme_color: '#FCDD84',
          created_at: new Date(),
          updated_at: new Date(),
          users: {
            id: 1,
            external_id: 'user-1',
            nickname: 'Test User',
            contacts: { photo_url: null },
            user_positions: []
          }
        }
      ] as any;

      prismaMock.practices.findMany.mockResolvedValue(mockPractices);
      prismaMock.practices.count.mockResolvedValue(1);
      prismaMock.comments.groupBy.mockResolvedValue([]);
      prismaMock.entity_tags.findMany.mockResolvedValue([]);
      prismaMock.practice_checkins.groupBy.mockResolvedValue([]);
      prismaMock.entity_resources.findMany.mockResolvedValue([]);

      const result = await findAll({ page: 1, limit: 20 });

      expect(result.success).toBe(true);
      expect(result.data).toHaveLength(1);
      expect(result.data[0].title).toBe('Test Practice');
      expect(result.data[0].progressPercentage).toBe(50);
      expect(result.data[0].checkInCount).toBe(0);
      expect(result.data[0].themeColor).toBe('#FCDD84');
      expect(mockLoggerService.info).toHaveBeenCalledWith(
        'Practice list retrieved',
        expect.any(Object)
      );
    });

    it('should handle search filtering', async () => {
      prismaMock.practices.findMany.mockResolvedValue([]);
      prismaMock.practices.count.mockResolvedValue(0);
      prismaMock.comments.groupBy.mockResolvedValue([]);
      prismaMock.entity_tags.findMany.mockResolvedValue([]);
      prismaMock.practice_checkins.groupBy.mockResolvedValue([]);
      prismaMock.entity_resources.findMany.mockResolvedValue([]);

      await findAll({ search: 'test search' });

      expect(prismaMock.practices.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            AND: expect.arrayContaining([{
              OR: [
                { title: { contains: 'test search', mode: 'insensitive' } },
                { practice_action: { contains: 'test search', mode: 'insensitive' } }
              ]
            }])
          })
        })
      );
    });

    it('should handle status filtering', async () => {
      prismaMock.practices.findMany.mockResolvedValue([]);
      prismaMock.practices.count.mockResolvedValue(0);
      prismaMock.comments.groupBy.mockResolvedValue([]);
      prismaMock.entity_tags.findMany.mockResolvedValue([]);
      prismaMock.practice_checkins.groupBy.mockResolvedValue([]);
      prismaMock.entity_resources.findMany.mockResolvedValue([]);

      await findAll({ status: 'active' });

      expect(prismaMock.practices.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            status: 'active'
          })
        })
      );
    });

    it('should throw error when database fails', async () => {
      prismaMock.practices.findMany.mockRejectedValue(new Error('Database error'));

      await expect(findAll({})).rejects.toThrow('Database error');
      expect(mockLoggerService.error).toHaveBeenCalled();
    });
  });

  describe('findById', () => {
    it.each([
      { viewer: undefined, shared: false, visible: false },
      { viewer: 2, shared: false, visible: false },
      { viewer: 1, shared: false, visible: true },
      { viewer: undefined, shared: true, visible: true },
      { viewer: 2, shared: true, visible: true },
    ])('returns the correct expectation for viewer=$viewer and shared=$shared', async ({ viewer, shared, visible }) => {
      const mockPractice = {
        id: 1,
        external_id: 'test-practice-uuid',
        user_id: 1,
        expected_outcome: 'Understand a podcast',
        expected_outcome_shared: shared,
        title: 'Test Practice',
        practice_action: '閱讀技術書籍',
        start_date: new Date('2025-01-01'),
        end_date: new Date('2025-01-14'),
        duration_days: 14,
        frequency_min_days: 4,
        frequency_max_days: 7,
        session_duration_minutes: 30,
        practice_time_periods: ['morning', 'evening'],
        status: 'active',
        has_resources: false,
        progress_percentage: 50, // Use plain number
        first_checkin_at: new Date(),
        theme_color: '#FCDD84',
        created_at: new Date(),
        updated_at: new Date(),
        deleted_at: null,
        users: {
          id: 1,
          external_id: 'user-1',
          nickname: 'Test User',
          contacts: { photo_url: null },
          user_positions: []
        }
      } as any;

      prismaMock.practices.findUnique.mockResolvedValue(mockPractice);
      prismaMock.comments.groupBy.mockResolvedValue([]);
      prismaMock.entity_tags.findMany.mockResolvedValue([]);
      prismaMock.practice_checkins.groupBy.mockResolvedValue([]);
      prismaMock.entity_resources.findMany.mockResolvedValue([]);

      const result = await findById(1, viewer);

      expect(result.data.expectedOutcome).toBe(visible ? 'Understand a podcast' : undefined);
      expect(result.data.expectedOutcomeShared).toBe(visible ? shared : undefined);
      expect(result.success).toBe(true);
      expect(result.data.id).toBe('test-practice-uuid');
      expect(result.data.title).toBe('Test Practice');
      expect(result.data.progressPercentage).toBe(50);
      expect(result.data.checkInCount).toBe(0);
      expect(result.data.themeColor).toBe('#FCDD84');
    });

    it('should record view when userId provided', async () => {
      const mockPractice = {
        id: 1,
        external_id: 'practice-uuid',
        title: 'Test Practice',
        status: 'active',
        progress_percentage: 20,
        practice_time_periods: [],
        theme_color: '#FCDD84',
        created_at: new Date(),
        deleted_at: null,
        users: { id: 1, external_id: 'user-1', nickname: 'Test', contacts: null, user_positions: [] }
      } as any;

      prismaMock.practices.findUnique.mockResolvedValue(mockPractice);
      prismaMock.comments.groupBy.mockResolvedValue([]);
      prismaMock.entity_tags.findMany.mockResolvedValue([]);
      prismaMock.practice_checkins.groupBy.mockResolvedValue([]);
      prismaMock.entity_resources.findMany.mockResolvedValue([]);

      await findById(1, 5);

      expect(mockLoggerService.info).toHaveBeenCalledWith(
        'Practice view recorded',
        { practiceId: 1, userId: 5 }
      );
    });

    it('should throw error when practice not found', async () => {
      prismaMock.practices.findUnique.mockResolvedValue(null);

      await expect(findById(999)).rejects.toThrow('實踐不存在');
    });
  });

  describe('unshared expectation stays private after schema synchronization', () => {
    const privateExpectation = 'Private unshared expectation must never reach another reader';
    const practiceWithPrivateExpectation = () => ({
      id: 1,
      external_id: 'practice-with-private-expectation',
      user_id: 1,
      cohort_id: null,
      title: 'Public practice',
      status: 'active',
      privacy_status: 'public',
      practice_time_periods: [],
      progress_percentage: 20,
      created_at: new Date('2026-12-01T00:00:00.000Z'),
      deleted_at: null,
      expected_outcome: privateExpectation,
      expected_outcome_shared: false,
      users: {
        id: 1,
        external_id: 'practice-owner',
        nickname: 'Owner',
        contacts: null,
        user_positions: []
      }
    });

    beforeEach(() => {
      prismaMock.comments.groupBy.mockResolvedValue([]);
      prismaMock.entity_tags.findMany.mockResolvedValue([]);
      prismaMock.practice_checkins.groupBy.mockResolvedValue([]);
      prismaMock.entity_resources.findMany.mockResolvedValue([]);
    });

    it.each([
      { audience: 'anonymous reader', viewerId: undefined },
      { audience: 'another signed-in reader', viewerId: 2 }
    ])('omits private expectation fields from the detail response for $audience', async ({ viewerId }) => {
      prismaMock.practices.findUnique.mockResolvedValue(practiceWithPrivateExpectation() as never);

      const response = JSON.parse(JSON.stringify(await findById(1, viewerId)));

      expect(response.success).toBe(true);
      expect(response.data).toEqual(expect.objectContaining({ id: 'practice-with-private-expectation', title: 'Public practice' }));
      expect(response.data).not.toHaveProperty('expected_outcome');
      expect(response.data).not.toHaveProperty('expected_outcome_shared');
      expect(response.data).not.toHaveProperty('expectedOutcome');
      expect(response.data).not.toHaveProperty('expectedOutcomeShared');
      expect(JSON.stringify(response)).not.toContain(privateExpectation);
    });

    it('omits private expectation fields from the public practice list', async () => {
      prismaMock.practices.findMany.mockResolvedValue([practiceWithPrivateExpectation()] as never);
      prismaMock.practices.count.mockResolvedValue(1);

      const response = JSON.parse(JSON.stringify(await findAll({ page: 1, limit: 20 })));

      expect(response.success).toBe(true);
      expect(response.data).toHaveLength(1);
      expect(response.data[0]).toEqual(expect.objectContaining({ id: 'practice-with-private-expectation', title: 'Public practice' }));
      expect(response.data[0]).not.toHaveProperty('expected_outcome');
      expect(response.data[0]).not.toHaveProperty('expected_outcome_shared');
      expect(response.data[0]).not.toHaveProperty('expectedOutcome');
      expect(response.data[0]).not.toHaveProperty('expectedOutcomeShared');
      expect(JSON.stringify(response)).not.toContain(privateExpectation);
    });
  });

  describe('create', () => {
    const mockCreateRequest = {
      title: 'New Practice',
      practiceAction: '閱讀技術書籍',
      startDate: new Date().toISOString().split('T')[0],
      durationDays: 14,
      frequencyMinDays: 4,
      frequencyMaxDays: 7,
      sessionDurationMinutes: 30,
      practiceTimePeriods: ['morning', 'evening'] as ('morning' | 'afternoon' | 'evening' | 'night')[],
      tags: ['test'],
      resources: []
    };

    it('should create practice successfully with status not_started and progress 20', async () => {
      const mockCreatedPractice = {
        id: 1,
        external_id: 'practice-uuid-1',
        title: 'New Practice',
        practice_action: '閱讀技術書籍',
        start_date: new Date(),
        end_date: new Date(Date.now() + 13 * 86400000),
        duration_days: 14,
        frequency_min_days: 4,
        frequency_max_days: 7,
        session_duration_minutes: 30,
        practice_time_periods: ['morning', 'evening'],
        status: 'not_started',
        has_resources: false,
        progress_percentage: 20, // Use plain number
        first_checkin_at: null,
        theme_color: '#FCDD84',
        created_at: new Date(),
        updated_at: new Date(),
        users: {
          id: 1,
          external_id: 'user-1',
          nickname: 'Test User',
          contacts: { photo_url: null },
          user_positions: []
        }
      } as any;

      prismaMock.practices.count.mockResolvedValue(0); // For theme color assignment
      prismaMock.practices.create.mockResolvedValue(mockCreatedPractice);
      prismaMock.tags.upsert.mockResolvedValue({ id: 1, name: 'test' } as any);
      prismaMock.entity_tags.upsert.mockResolvedValue({} as any);
      // Fire-and-forget: create calls prisma.follows.findMany().then(...)
      prismaMock.follows.findMany.mockResolvedValue([] as any);

      const result = await create(mockCreateRequest, 1);

      expect(result.success).toBe(true);
      expect(result.data.title).toBe('New Practice');
      expect(result.data.status).toBe('not_started');
      expect(result.data.progressPercentage).toBe(20);
      expect(result.data.checkInCount).toBe(0);
      expect(result.data.themeColor).toBe('#FCDD84');
      expect(mockLoggerService.info).toHaveBeenCalledWith(
        'Practice created',
        expect.objectContaining({ practiceId: 1, userId: 1 })
      );
    });

    // daodao#277：結束日含開始日當天（開始日 + 天數 − 1），與範本庫、梯次指派同一規則
    it('writes end_date = startDate + durationDays - 1', async () => {
      prismaMock.practices.count.mockResolvedValue(0);
      prismaMock.practices.create.mockResolvedValue({
        id: 1, external_id: 'practice-uuid', title: 'New Practice', status: 'not_started', progress_percentage: 20,
        practice_time_periods: [], theme_color: '#FCDD84', created_at: new Date(),
        users: { id: 1, external_id: 'user-1', nickname: 'Test', contacts: null, user_positions: [] }
      } as any);
      prismaMock.follows.findMany.mockResolvedValue([] as any);

      await create({ ...mockCreateRequest, startDate: '2026-10-20', durationDays: 7, tags: [] }, 1);

      const data = prismaMock.practices.create.mock.calls[0][0].data as { start_date: Date; end_date: Date };
      expect(data.start_date.toISOString()).toBe('2026-10-20T00:00:00.000Z');
      expect(data.end_date.toISOString()).toBe('2026-10-26T00:00:00.000Z');
    });

    it('should handle tag linking', async () => {
      const mockCreatedPractice = {
        id: 1,
        external_id: 'practice-uuid',
        title: 'New Practice',
        status: 'not_started',
        progress_percentage: 20,
        practice_time_periods: [],
        theme_color: '#FCDD84',
        created_at: new Date(),
        users: { id: 1, external_id: 'user-1', nickname: 'Test', contacts: null, user_positions: [] }
      } as any;

      prismaMock.practices.count.mockResolvedValue(0); // For theme color assignment
      prismaMock.practices.create.mockResolvedValue(mockCreatedPractice);
      prismaMock.tags.upsert.mockResolvedValue({ id: 1, name: 'test' } as any);
      prismaMock.entity_tags.upsert.mockResolvedValue({} as any);
      // Fire-and-forget: create calls prisma.follows.findMany().then(...)
      prismaMock.follows.findMany.mockResolvedValue([] as any);

      await create(mockCreateRequest, 1);

      expect(prismaMock.tags.upsert).toHaveBeenCalledWith({
        where: { name: 'test' },
        update: {},
        create: { name: 'test' }
      });
    });

    it('should throw error when creation fails', async () => {
      prismaMock.practices.count.mockResolvedValue(0); // For theme color assignment
      prismaMock.practices.create.mockRejectedValue(new Error('Database error'));

      await expect(create(mockCreateRequest, 1)).rejects.toThrow('Database error');
      expect(mockLoggerService.error).toHaveBeenCalled();
    });

    it('should send PE01 email when creating non-draft practice', async () => {
      const mockCreatedPractice = {
        id: 1,
        external_id: 'practice-uuid-1',
        title: 'New Practice',
        status: 'not_started',
        progress_percentage: 20,
        practice_time_periods: ['morning'],
        theme_color: '#FCDD84',
        created_at: new Date(),
        users: { id: 1, external_id: 'user-1', nickname: 'Test', contacts: null, user_positions: [] }
      } as any;

      prismaMock.practices.count.mockResolvedValue(0);
      prismaMock.practices.create.mockResolvedValue(mockCreatedPractice);
      prismaMock.tags.upsert.mockResolvedValue({ id: 1, name: 'test' } as any);
      prismaMock.entity_tags.upsert.mockResolvedValue({} as any);
      // Fire-and-forget: create calls prisma.follows.findMany().then(...)
      prismaMock.follows.findMany.mockResolvedValue([] as any);

      await create({ ...mockCreateRequest, isDraft: false }, 1);

      expect(mockEnqueuePracticeEmail).toHaveBeenCalledWith('PE01', 1, 1);
    });

    it('should notify user followers and connected partners when creating non-draft practice', async () => {
      const mockCreatedPractice = {
        id: 1,
        external_id: 'practice-uuid-1',
        title: 'New Practice',
        status: 'not_started',
        privacy_status: 'public',
        progress_percentage: 20,
        practice_time_periods: ['morning'],
        theme_color: '#FCDD84',
        created_at: new Date(),
        users: { id: 1, external_id: 'user-1', nickname: 'Test', contacts: null, user_positions: [] }
      } as any;

      prismaMock.practices.count.mockResolvedValue(0);
      prismaMock.practices.create.mockResolvedValue(mockCreatedPractice);
      prismaMock.tags.upsert.mockResolvedValue({ id: 1, name: 'test' } as any);
      prismaMock.entity_tags.upsert.mockResolvedValue({} as any);
      prismaMock.follows.findMany.mockResolvedValue([
        { follower_id: 2 },
        { follower_id: 3 },
      ] as any);
      prismaMock.connections.findMany.mockResolvedValue([
        { user_a_id: 1, user_b_id: 3 },
        { user_a_id: 1, user_b_id: 4 },
      ] as any);

      await create({ ...mockCreateRequest, isDraft: false }, 1);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      const practiceCreatedCalls = mockCreateEvent.mock.calls.filter(
        (call: any[]) => call[0]?.type === 'PracticeCreated'
      );
      expect(practiceCreatedCalls).toHaveLength(3);
      expect(practiceCreatedCalls.map((call: any[]) => call[0].recipientId)).toEqual(
        expect.arrayContaining([2, 3, 4])
      );
      practiceCreatedCalls.forEach((call: any[]) => {
        expect(call[0]).toMatchObject({
          actorId: 1,
          entityType: 'practice',
          entityId: 1,
          priority: 'P1',
          payload: { practice_title: 'New Practice' },
        });
      });
    });

    it.each(['private', 'delayed'])(
      'should not notify followers or connected partners for %s practice creation',
      async (privacyStatus) => {
        const mockCreatedPractice = {
          id: 1,
          external_id: 'practice-uuid-1',
          title: 'Non Public Practice',
          status: 'not_started',
          privacy_status: privacyStatus,
          progress_percentage: 20,
          practice_time_periods: ['morning'],
          theme_color: '#FCDD84',
          created_at: new Date(),
          users: { id: 1, external_id: 'user-1', nickname: 'Test', contacts: null, user_positions: [] }
        } as any;

        prismaMock.practices.count.mockResolvedValue(0);
        prismaMock.practices.create.mockResolvedValue(mockCreatedPractice);
        prismaMock.tags.upsert.mockResolvedValue({ id: 1, name: 'test' } as any);
        prismaMock.entity_tags.upsert.mockResolvedValue({} as any);

        await create({ ...mockCreateRequest, isDraft: false }, 1);
        await Promise.resolve();
        await Promise.resolve();

        expect(mockCreateEvent).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: 'PracticeCreated' })
        );
      }
    );

    it('should NOT send PE01 email when creating draft practice', async () => {
      const mockCreatedPractice = {
        id: 1,
        external_id: 'practice-uuid-1',
        title: 'Draft Practice',
        status: 'draft',
        progress_percentage: 20,
        practice_time_periods: ['morning'],
        theme_color: '#FCDD84',
        created_at: new Date(),
        users: { id: 1, external_id: 'user-1', nickname: 'Test', contacts: null, user_positions: [] }
      } as any;

      prismaMock.practices.count.mockResolvedValue(0);
      prismaMock.practices.create.mockResolvedValue(mockCreatedPractice);
      prismaMock.tags.upsert.mockResolvedValue({ id: 1, name: 'test' } as any);
      prismaMock.entity_tags.upsert.mockResolvedValue({} as any);

      await create({ ...mockCreateRequest, isDraft: true }, 1);

      expect(mockEnqueuePracticeEmail).not.toHaveBeenCalled();
    });

    describe('initial status by start date (daodao#212)', () => {
      // 固定在 2026-10-12 10:00 Asia/Taipei，避免跨台灣午夜時測試不穩
      beforeAll(() => {
        jest.useFakeTimers({ now: new Date('2026-10-12T02:00:00.000Z'), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'setTimeout', 'setInterval'] });
      });
      afterAll(() => {
        jest.useRealTimers();
      });

      const taipeiDay = (offsetDays: number) => {
        const d = new Date(Date.now() + offsetDays * 86400000);
        return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Taipei' });
      };
      const createdStatus = (callIndex = 0) =>
        (prismaMock.practices.create.mock.calls[callIndex][0] as any).data.status;

      beforeEach(() => {
        prismaMock.practices.count.mockResolvedValue(0);
        prismaMock.practices.create.mockResolvedValue({
          id: 1,
          external_id: 'practice-uuid-1',
          title: 'New Practice',
          status: 'active',
          progress_percentage: 20,
          practice_time_periods: ['morning'],
          theme_color: '#FCDD84',
          created_at: new Date(),
          users: { id: 1, external_id: 'user-1', nickname: 'Test', contacts: null, user_positions: [] }
        } as any);
        prismaMock.tags.upsert.mockResolvedValue({ id: 1, name: 'test' } as any);
        prismaMock.entity_tags.upsert.mockResolvedValue({} as any);
      });

      it('creates a practice starting today as active so it shows under 進行中', async () => {
        await create({ ...mockCreateRequest, startDate: taipeiDay(0), isDraft: false }, 1);
        expect(createdStatus()).toBe('active');
      });

      it('creates a practice starting in the future as not_started', async () => {
        await create({ ...mockCreateRequest, startDate: taipeiDay(3), isDraft: false }, 1);
        expect(createdStatus()).toBe('not_started');
      });

      it('keeps drafts as draft regardless of start date', async () => {
        await create({ ...mockCreateRequest, startDate: taipeiDay(0), isDraft: true }, 1);
        expect(createdStatus()).toBe('draft');
      });

      it('applies the rule per segment in batch create', async () => {
        await batchCreate(
          [
            { ...mockCreateRequest, startDate: taipeiDay(0), durationDays: 7, isDraft: false },
            { ...mockCreateRequest, startDate: taipeiDay(7), durationDays: 7, isDraft: false },
          ],
          1
        );
        expect(createdStatus(0)).toBe('active');
        expect(createdStatus(1)).toBe('not_started');
      });
    });
  });

  describe('update', () => {
    const mockUpdateRequest = {
      title: 'Updated Practice'
    };

    it('should update practice successfully when status allows edit', async () => {
      const mockExistingPractice = {
        id: 1,
        user_id: 1,
        status: 'not_started',
        practice_time_periods: [],
        created_at: new Date(),
        deleted_at: null
      };
      const mockUpdatedPractice = {
        id: 1,
        external_id: 'practice-uuid',
        title: 'Updated Practice',
        status: 'not_started',
        progress_percentage: 20,
        practice_time_periods: [],
        theme_color: '#FCDD84',
        created_at: new Date(),
        deleted_at: null,
        users: { id: 1, external_id: 'user-1', nickname: 'Test', contacts: null, user_positions: [] }
      } as any;

      prismaMock.practices.findUnique.mockResolvedValue(mockExistingPractice as any);
      prismaMock.practice_checkins.count.mockResolvedValue(0);
      prismaMock.practices.update.mockResolvedValue(mockUpdatedPractice);
      prismaMock.comments.groupBy.mockResolvedValue([]);
      prismaMock.entity_tags.findMany.mockResolvedValue([]);
      prismaMock.practice_checkins.groupBy.mockResolvedValue([]);

      const result = await update(1, mockUpdateRequest, 1);

      expect(result.success).toBe(true);
      expect(result.data.title).toBe('Updated Practice');
      expect(result.data.checkInCount).toBe(0);
      expect(result.data.themeColor).toBe('#FCDD84');
    });

    // daodao#277：改開始日／天數時重算的結束日與建立時同一規則
    it('recomputes end_date = startDate + durationDays - 1 on update', async () => {
      prismaMock.practices.findUnique.mockResolvedValue({
        id: 1, user_id: 1, status: 'not_started', practice_time_periods: [], created_at: new Date(), deleted_at: null
      } as any);
      prismaMock.practice_checkins.count.mockResolvedValue(0);
      prismaMock.practices.update.mockResolvedValue({
        id: 1, external_id: 'practice-uuid', title: 'Updated Practice', status: 'not_started', progress_percentage: 20,
        practice_time_periods: [], theme_color: '#FCDD84', created_at: new Date(), deleted_at: null,
        users: { id: 1, external_id: 'user-1', nickname: 'Test', contacts: null, user_positions: [] }
      } as any);
      prismaMock.comments.groupBy.mockResolvedValue([]);
      prismaMock.entity_tags.findMany.mockResolvedValue([]);
      prismaMock.practice_checkins.groupBy.mockResolvedValue([]);

      await update(1, { startDate: '2026-10-20', durationDays: 7 }, 1);

      const data = prismaMock.practices.update.mock.calls[0][0].data as { end_date: Date };
      expect(data.end_date.toISOString()).toBe('2026-10-26T00:00:00.000Z');
    });

    it('should fan out regular updates only for public practice', async () => {
      const mockExistingPractice = {
        id: 1,
        user_id: 1,
        status: 'not_started',
        practice_time_periods: [],
        created_at: new Date(),
        deleted_at: null
      };
      const mockUpdatedPractice = {
        id: 1,
        external_id: 'practice-uuid',
        title: 'Updated Practice',
        status: 'not_started',
        privacy_status: 'public',
        progress_percentage: 20,
        practice_time_periods: [],
        theme_color: '#FCDD84',
        created_at: new Date(),
        deleted_at: null,
        users: { id: 1, external_id: 'user-1', nickname: 'Test', contacts: null, user_positions: [] }
      } as any;

      prismaMock.practices.findUnique.mockResolvedValue(mockExistingPractice as any);
      prismaMock.practice_checkins.count.mockResolvedValue(0);
      prismaMock.practices.update.mockResolvedValue(mockUpdatedPractice);
      prismaMock.comments.groupBy.mockResolvedValue([]);
      prismaMock.entity_tags.findMany.mockResolvedValue([]);
      prismaMock.practice_checkins.groupBy.mockResolvedValue([]);

      await update(1, mockUpdateRequest, 1);
      await Promise.resolve();
      await Promise.resolve();

      expect(mockFanoutToPracticeFollowers).toHaveBeenCalledWith(
        'follow.practice_update',
        1,
        1,
        { practiceId: 1 }
      );
      expect(mockFanoutToConnectedPartners).toHaveBeenCalledWith(
        'connect.partner_update',
        1,
        { practiceId: 1 }
      );
    });

    it.each(['private', 'delayed'])(
      'should not fan out regular updates for %s practice',
      async (privacyStatus) => {
        const mockExistingPractice = {
          id: 1,
          user_id: 1,
          status: 'not_started',
          practice_time_periods: [],
          created_at: new Date(),
          deleted_at: null
        };
        const mockUpdatedPractice = {
          id: 1,
          external_id: 'practice-uuid',
          title: 'Updated Practice',
          status: 'not_started',
          privacy_status: privacyStatus,
          progress_percentage: 20,
          practice_time_periods: [],
          theme_color: '#FCDD84',
          created_at: new Date(),
          deleted_at: null,
          users: { id: 1, external_id: 'user-1', nickname: 'Test', contacts: null, user_positions: [] }
        } as any;

        prismaMock.practices.findUnique.mockResolvedValue(mockExistingPractice as any);
        prismaMock.practice_checkins.count.mockResolvedValue(0);
        prismaMock.practices.update.mockResolvedValue(mockUpdatedPractice);
        prismaMock.comments.groupBy.mockResolvedValue([]);
        prismaMock.entity_tags.findMany.mockResolvedValue([]);
        prismaMock.practice_checkins.groupBy.mockResolvedValue([]);

        await update(1, mockUpdateRequest, 1);
        await Promise.resolve();
        await Promise.resolve();

        expect(mockFanoutToPracticeFollowers).not.toHaveBeenCalled();
        expect(mockFanoutToConnectedPartners).not.toHaveBeenCalled();
      }
    );

    it('should throw error when practice not found', async () => {
      prismaMock.practices.findUnique.mockResolvedValue(null);

      await expect(update(999, mockUpdateRequest, 1)).rejects.toThrow('實踐不存在');
    });

    // daodao#590 AC-03／AC-04：期待文字與分享一起儲存；清空或只有空白時回到私人空白
    describe('expected outcome', () => {
      const savedData = async (request: Parameters<typeof update>[1]): Promise<Record<string, unknown>> => {
        prismaMock.practices.findUnique.mockResolvedValue({
          id: 1, user_id: 1, status: 'not_started', practice_time_periods: [], created_at: new Date(), deleted_at: null
        } as any);
        prismaMock.practice_checkins.count.mockResolvedValue(0);
        prismaMock.practices.update.mockResolvedValue({
          id: 1, external_id: 'practice-uuid', title: 'T', status: 'not_started', practice_time_periods: [],
          created_at: new Date(), deleted_at: null, expected_outcome: null, expected_outcome_shared: false,
          users: { id: 1, external_id: 'user-1', nickname: 'Test', contacts: null, user_positions: [] }
        } as any);
        prismaMock.comments.groupBy.mockResolvedValue([]);
        prismaMock.entity_tags.findMany.mockResolvedValue([]);
        prismaMock.practice_checkins.groupBy.mockResolvedValue([]);
        await update(1, request, 1);
        return prismaMock.practices.update.mock.calls[0][0].data as Record<string, unknown>;
      };

      it.each([
        { request: { expectedOutcome: '  聽懂 podcast  ', expectedOutcomeShared: true }, outcome: '聽懂 podcast', shared: true },
        { request: { expectedOutcome: '聽懂 podcast', expectedOutcomeShared: false }, outcome: '聽懂 podcast', shared: false },
        { request: { expectedOutcome: '   ', expectedOutcomeShared: true }, outcome: null, shared: false },
        { request: { expectedOutcome: null, expectedOutcomeShared: true }, outcome: null, shared: false },
        // 只送新文字、沒帶分享設定：不能沿用舊的「公開」把作者沒確認過的新文字公開
        { request: { expectedOutcome: '改寫後的期待' }, outcome: '改寫後的期待', shared: false },
      ])('saves $request as outcome=$outcome shared=$shared', async ({ request, outcome, shared }) => {
        const data = await savedData(request);
        expect(data.expected_outcome).toBe(outcome);
        expect(data.expected_outcome_shared).toBe(shared);
      });

      it('leaves the expectation untouched when other fields are updated', async () => {
        const data = await savedData({ title: 'Renamed' });
        expect(data).not.toHaveProperty('expected_outcome');
        expect(data).not.toHaveProperty('expected_outcome_shared');
      });

      it('rejects a non-owner changing the expectation', async () => {
        prismaMock.practices.findUnique.mockResolvedValue({ id: 1, user_id: 2, status: 'not_started', deleted_at: null } as any);
        await expect(update(1, { expectedOutcome: 'x', expectedOutcomeShared: true }, 1)).rejects.toThrow('沒有權限修改此實踐');
        expect(prismaMock.practices.update).not.toHaveBeenCalled();
      });
    });

    it('should throw error when user lacks permission', async () => {
      const mockPractice = { id: 1, user_id: 2, status: 'not_started', deleted_at: null }; // Different user

      prismaMock.practices.findUnique.mockResolvedValue(mockPractice as any);

      await expect(update(1, mockUpdateRequest, 1)).rejects.toThrow('沒有權限修改此實踐');
    });

    it('should throw error when status does not allow edit (archived)', async () => {
      const mockPractice = { id: 1, user_id: 1, status: 'archived', deleted_at: null };

      prismaMock.practices.findUnique.mockResolvedValue(mockPractice as any);

      await expect(update(1, mockUpdateRequest, 1)).rejects.toThrow('此實踐已封存，請先取消封存再進行編輯');
    });

    it('should strip locked fields and throw when no updatable fields remain after check-in', async () => {
      const mockPractice = {
        id: 1,
        user_id: 1,
        status: 'active',
        first_checkin_at: new Date(),
        deleted_at: null
      };

      prismaMock.practices.findUnique.mockResolvedValue(mockPractice as any);
      prismaMock.practice_checkins.count.mockResolvedValue(1); // Has check-ins

      // startDate is a locked field - after stripping, no fields remain
      await expect(update(1, { startDate: '2025-03-01' }, 1)).rejects.toThrow('沒有可更新的欄位');
    });

    it('should allow updating non-locked fields when locked fields are also present after check-in', async () => {
      const mockExistingPractice = {
        id: 1,
        user_id: 1,
        status: 'active',
        first_checkin_at: new Date(),
        practice_time_periods: ['morning'],
        created_at: new Date(),
        deleted_at: null
      };
      const mockUpdatedPractice = {
        id: 1,
        external_id: 'practice-uuid',
        title: 'Updated Title',
        status: 'active',
        progress_percentage: 50,
        practice_time_periods: ['morning'],
        theme_color: '#FCDD84',
        created_at: new Date(),
        deleted_at: null,
        users: { id: 1, external_id: 'user-1', nickname: 'Test', contacts: null, user_positions: [] }
      } as any;

      prismaMock.practices.findUnique.mockResolvedValue(mockExistingPractice as any);
      prismaMock.practice_checkins.count.mockResolvedValue(1); // Has check-ins
      prismaMock.practices.update.mockResolvedValue(mockUpdatedPractice);
      prismaMock.comments.groupBy.mockResolvedValue([]);
      prismaMock.entity_tags.findMany.mockResolvedValue([]);
      prismaMock.practice_checkins.groupBy.mockResolvedValue([]);

      // Send both locked (startDate) and non-locked (title) fields
      const result = await update(1, { title: 'Updated Title', startDate: '2025-03-01' }, 1);

      expect(result.success).toBe(true);
      expect(result.data.title).toBe('Updated Title');
    });

    it('should send PE01 email when publishing draft (draft -> not_started)', async () => {
      const mockExistingPractice = {
        id: 1,
        user_id: 1,
        status: 'draft', // Was draft
        practice_time_periods: [],
        created_at: new Date(),
        deleted_at: null
      };
      const mockUpdatedPractice = {
        id: 1,
        external_id: 'practice-uuid',
        title: 'Published Practice',
        status: 'not_started', // Now published
        progress_percentage: 20,
        practice_time_periods: [],
        theme_color: '#FCDD84',
        created_at: new Date(),
        deleted_at: null,
        users: { id: 1, external_id: 'user-1', nickname: 'Test', contacts: null, user_positions: [] }
      } as any;

      prismaMock.practices.findUnique.mockResolvedValue(mockExistingPractice as any);
      prismaMock.practice_checkins.count.mockResolvedValue(0);
      prismaMock.practices.update.mockResolvedValue(mockUpdatedPractice);
      prismaMock.comments.groupBy.mockResolvedValue([]);
      prismaMock.entity_tags.findMany.mockResolvedValue([]);
      prismaMock.practice_checkins.groupBy.mockResolvedValue([]);
      // Fire-and-forget: update calls prisma.follows.findMany().then(...)
      prismaMock.follows.findMany.mockResolvedValue([] as any);

      await update(1, { status: 'not_started' }, 1);

      expect(mockEnqueuePracticeEmail).toHaveBeenCalledWith('PE01', 1, 1);
    });

    it('should notify user followers and connected partners when publishing draft', async () => {
      const mockExistingPractice = {
        id: 1,
        user_id: 1,
        status: 'draft',
        practice_time_periods: [],
        created_at: new Date(),
        deleted_at: null
      };
      const mockUpdatedPractice = {
        id: 1,
        external_id: 'practice-uuid',
        title: 'Published Practice',
        status: 'not_started',
        privacy_status: 'public',
        progress_percentage: 20,
        practice_time_periods: [],
        theme_color: '#FCDD84',
        created_at: new Date(),
        deleted_at: null,
        users: { id: 1, external_id: 'user-1', nickname: 'Test', contacts: null, user_positions: [] }
      } as any;

      prismaMock.practices.findUnique.mockResolvedValue(mockExistingPractice as any);
      prismaMock.practice_checkins.count.mockResolvedValue(0);
      prismaMock.practices.update.mockResolvedValue(mockUpdatedPractice);
      prismaMock.comments.groupBy.mockResolvedValue([]);
      prismaMock.entity_tags.findMany.mockResolvedValue([]);
      prismaMock.practice_checkins.groupBy.mockResolvedValue([]);
      prismaMock.follows.findMany.mockResolvedValue([{ follower_id: 2 }] as any);
      prismaMock.connections.findMany.mockResolvedValue([{ user_a_id: 1, user_b_id: 3 }] as any);

      await update(1, { status: 'not_started' }, 1);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      const practiceCreatedCalls = mockCreateEvent.mock.calls.filter(
        (call: any[]) => call[0]?.type === 'PracticeCreated'
      );
      expect(practiceCreatedCalls).toHaveLength(2);
      expect(practiceCreatedCalls.map((call: any[]) => call[0].recipientId)).toEqual(
        expect.arrayContaining([2, 3])
      );
      expect(mockFanoutToPracticeFollowers).not.toHaveBeenCalled();
      expect(mockFanoutToConnectedPartners).not.toHaveBeenCalled();
    });

    it('should NOT send PE01 email for regular updates (not publishing draft)', async () => {
      const mockExistingPractice = {
        id: 1,
        user_id: 1,
        status: 'not_started', // Already published
        practice_time_periods: [],
        created_at: new Date(),
        deleted_at: null
      };
      const mockUpdatedPractice = {
        id: 1,
        external_id: 'practice-uuid',
        title: 'Updated Title',
        status: 'not_started',
        progress_percentage: 20,
        practice_time_periods: [],
        theme_color: '#FCDD84',
        created_at: new Date(),
        deleted_at: null,
        users: { id: 1, external_id: 'user-1', nickname: 'Test', contacts: null, user_positions: [] }
      } as any;

      prismaMock.practices.findUnique.mockResolvedValue(mockExistingPractice as any);
      prismaMock.practice_checkins.count.mockResolvedValue(0);
      prismaMock.practices.update.mockResolvedValue(mockUpdatedPractice);
      prismaMock.comments.groupBy.mockResolvedValue([]);
      prismaMock.entity_tags.findMany.mockResolvedValue([]);
      prismaMock.practice_checkins.groupBy.mockResolvedValue([]);

      await update(1, { title: 'Updated Title' }, 1);

      expect(mockEnqueuePracticeEmail).not.toHaveBeenCalled();
    });

    describe('publishing a draft sets status by start date (daodao#212)', () => {
      // 固定在 2026-10-12 10:00 Asia/Taipei，避免跨台灣午夜時測試不穩
      beforeAll(() => {
        jest.useFakeTimers({ now: new Date('2026-10-12T02:00:00.000Z'), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'setTimeout', 'setInterval'] });
      });
      afterAll(() => {
        jest.useRealTimers();
      });

      const taipeiMidnight = (offsetDays: number) => {
        const d = new Date(Date.now() + offsetDays * 86400000);
        return new Date(`${d.toLocaleDateString('en-CA', { timeZone: 'Asia/Taipei' })}T00:00:00.000Z`);
      };
      const updatedStatus = () => (prismaMock.practices.update.mock.calls[0][0] as any).data.status;

      const arrange = (startDate: Date, status = 'draft', endDate: Date | null = null) => {
        prismaMock.practices.findUnique.mockResolvedValue({
          id: 1,
          user_id: 1,
          status,
          start_date: startDate,
          end_date: endDate,
          duration_days: 14,
          practice_time_periods: [],
          created_at: new Date(),
          deleted_at: null
        } as any);
        prismaMock.practice_checkins.count.mockResolvedValue(0);
        prismaMock.practices.update.mockResolvedValue({
          id: 1,
          external_id: 'practice-uuid',
          title: 'Published Practice',
          status: 'active',
          progress_percentage: 20,
          practice_time_periods: [],
          theme_color: '#FCDD84',
          created_at: new Date(),
          deleted_at: null,
          users: { id: 1, external_id: 'user-1', nickname: 'Test', contacts: null, user_positions: [] }
        } as any);
        prismaMock.comments.groupBy.mockResolvedValue([]);
        prismaMock.entity_tags.findMany.mockResolvedValue([]);
        prismaMock.practice_checkins.groupBy.mockResolvedValue([]);
      };

      it('publishes a draft that starts today as active', async () => {
        arrange(taipeiMidnight(0));
        await update(1, { isDraft: false }, 1);
        expect(updatedStatus()).toBe('active');
      });

      it('publishes a draft that starts in the future as not_started', async () => {
        arrange(taipeiMidnight(3));
        await update(1, { isDraft: false }, 1);
        expect(updatedStatus()).toBe('not_started');
      });

      it('uses the start date sent in the same request', async () => {
        arrange(taipeiMidnight(3));
        await update(1, { isDraft: false, startDate: taipeiMidnight(0).toISOString().slice(0, 10) }, 1);
        expect(updatedStatus()).toBe('active');
      });

      it('moves an active practice without check-ins back to not_started when its start date is pushed to the future', async () => {
        arrange(taipeiMidnight(0), 'active');
        await update(1, { startDate: taipeiMidnight(3).toISOString().slice(0, 10) }, 1);
        expect(updatedStatus()).toBe('not_started');
      });

      it('moves a not_started practice to active when its start date is moved to today', async () => {
        arrange(taipeiMidnight(3), 'not_started');
        await update(1, { startDate: taipeiMidnight(0).toISOString().slice(0, 10) }, 1);
        expect(updatedStatus()).toBe('active');
      });

      it('publishes a draft via status=not_started as active when it starts today', async () => {
        arrange(taipeiMidnight(0));
        await update(1, { status: 'not_started' }, 1);
        expect(updatedStatus()).toBe('active');
      });

      // daodao#304：燈塔草稿期間已過才啟用，直接是已完成，不能打卡；也不寄「實踐建立」PE01
      it('publishes a draft whose end date has passed as completed', async () => {
        arrange(taipeiMidnight(-20), 'draft', taipeiMidnight(-7));
        await update(1, { status: 'active', isDraft: false }, 1);
        expect(updatedStatus()).toBe('completed');
        expect(mockEnqueuePracticeEmail).not.toHaveBeenCalled();
      });

      it('publishes a draft whose end date is today as active', async () => {
        arrange(taipeiMidnight(-13), 'draft', taipeiMidnight(0));
        await update(1, { status: 'active', isDraft: false }, 1);
        expect(updatedStatus()).toBe('active');
      });

      it('uses the end date recomputed from a start date sent in the same request', async () => {
        arrange(taipeiMidnight(-20), 'draft', taipeiMidnight(-7));
        await update(1, { isDraft: false, startDate: taipeiMidnight(0).toISOString().slice(0, 10) }, 1);
        expect(updatedStatus()).toBe('active');
      });

      it('does not change the status of a non-draft practice when isDraft=false is sent', async () => {
        arrange(taipeiMidnight(-20), 'completed');
        await update(1, { isDraft: false }, 1);
        expect(updatedStatus()).toBeUndefined();
      });
    });
  });

  // daodao#277：複製出的實踐從今天開始，結束日 = 開始日 + 天數 − 1（與範本庫、梯次指派同一規則）
  describe('copyPractice', () => {
    it('writes end_date = start_date + duration_days - 1', async () => {
      prismaMock.practices.findUnique.mockResolvedValue({
        id: 5, user_id: 1, cohort_id: null, deleted_at: null, privacy_status: 'public', status: 'active',
        title: '每天寫三行', practice_action: '書寫', duration_days: 7, session_duration_minutes: 30,
        frequency_min_days: 2, frequency_max_days: 4, practice_time_periods: [], other_context: null,
        theme_color: '#FCDD84', template_id: null
      } as any);
      prismaMock.entity_tags.findMany.mockResolvedValue([] as any);
      prismaMock.entity_resources.findMany.mockResolvedValue([] as any);
      prismaMock.practices.create.mockResolvedValue({ id: 9, external_id: 'copied-uuid' } as any);
      prismaMock.practices.update.mockResolvedValue({} as any);

      const result = await copyPractice(5, 1);

      expect(result.data.id).toBe('copied-uuid');
      const data = prismaMock.practices.create.mock.calls[0][0].data as { start_date: Date; end_date: Date };
      expect(data.end_date.getTime() - data.start_date.getTime()).toBe(6 * 86_400_000);
    });

    // daodao#336：開始日取台北日曆日，不受程序時區影響（台北 00:00–08:00 時 UTC 還是前一天）
    describe('start_date is today in Asia/Taipei', () => {
      afterEach(() => jest.useRealTimers());

      it.each([
        ['台北 00:00', '2026-10-22', '2026-10-28', '2026-10-21T16:00:00.000Z'],
        ['台北 07:59', '2026-10-22', '2026-10-28', '2026-10-21T23:59:00.000Z'],
        ['台北 08:00', '2026-10-22', '2026-10-28', '2026-10-22T00:00:00.000Z'],
        ['台北 14:00', '2026-10-22', '2026-10-28', '2026-10-22T06:00:00.000Z'],
      ])('%s 複製 7 天實踐：開始 %s、結束 %s', async (_label, expectedStart, expectedEnd, now) => {
        jest.useFakeTimers({ now: new Date(now), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'setTimeout', 'setInterval'] });
        prismaMock.practices.findUnique.mockResolvedValue({
          id: 5, user_id: 2, cohort_id: null, deleted_at: null, privacy_status: 'public', status: 'active',
          title: '每天寫三行', practice_action: '書寫', duration_days: 7, session_duration_minutes: 30,
          frequency_min_days: 2, frequency_max_days: 4, practice_time_periods: [], other_context: null,
          theme_color: '#FCDD84', template_id: null
        } as any);
        prismaMock.entity_tags.findMany.mockResolvedValue([] as any);
        prismaMock.entity_resources.findMany.mockResolvedValue([] as any);
        prismaMock.practices.create.mockResolvedValue({ id: 9, external_id: 'copied-uuid' } as any);
        prismaMock.practices.update.mockResolvedValue({} as any);

        await copyPractice(5, 1);

        const data = prismaMock.practices.create.mock.calls[0][0].data as { start_date: Date; end_date: Date; status: string };
        expect(data.start_date.toISOString()).toBe(`${expectedStart}T00:00:00.000Z`);
        expect(data.end_date.toISOString()).toBe(`${expectedEnd}T00:00:00.000Z`);
        expect(data.status).toBe('active');
      });
    });
  });

  describe('deleteFunction', () => {
    it('should soft delete practice successfully', async () => {
      const mockPractice = { id: 1, user_id: 1, deleted_at: null };
      
      prismaMock.practices.findUnique.mockResolvedValue(mockPractice as any);
      prismaMock.practices.update.mockResolvedValue({ ...mockPractice, status: 'archived' } as any);

      const result = await deleteFunction(1, 1);

      expect(result.success).toBe(true);
      expect(result.data.success).toBe(true);
      expect(prismaMock.practices.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: {
          deleted_at: expect.any(Date),
          updated_at: expect.any(Date)
        }
      });
    });

    it('should throw error when practice not found', async () => {
      prismaMock.practices.findUnique.mockResolvedValue(null);

      await expect(deleteFunction(999, 1)).rejects.toThrow('實踐不存在');
    });

    it('should throw error when user lacks permission', async () => {
      const mockPractice = { id: 1, user_id: 2, deleted_at: null }; // Different user

      prismaMock.practices.findUnique.mockResolvedValue(mockPractice as any);

      await expect(deleteFunction(1, 1)).rejects.toThrow('沒有權限刪除此實踐');
    });
  });

  describe('findUserPractices', () => {
    it('should delegate to findAll with userId', async () => {
      prismaMock.practices.findMany.mockResolvedValue([]);
      prismaMock.practices.count.mockResolvedValue(0);
      prismaMock.comments.groupBy.mockResolvedValue([]);
      prismaMock.entity_tags.findMany.mockResolvedValue([]);
      prismaMock.practice_checkins.groupBy.mockResolvedValue([]);
      prismaMock.entity_resources.findMany.mockResolvedValue([]);

      const result = await findUserPractices(5, { page: 1, limit: 10 });

      expect(result.success).toBe(true);
      expect(prismaMock.practices.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            user_id: 5
          })
        })
      );
    });
  });

  describe('getUserStats', () => {
    it('should calculate user practice statistics correctly', async () => {
      const mockPracticeStats = {
        _count: { id: 10 },
        _min: null,
        _sum: null
      } as any;

      const mockCheckInStats = {
        _count: { id: 45 },
        _avg: null,
        _max: null,
        _min: null,
        _sum: null
      } as any;

      const mockStatusCounts = [
        { status: 'active', _count: { id: 6 } },
        { status: 'completed', _count: { id: 3 } },
        { status: 'not_started', _count: { id: 1 } }
      ] as any;

      prismaMock.practices.aggregate.mockResolvedValue(mockPracticeStats);
      prismaMock.practice_checkins.aggregate.mockResolvedValue(mockCheckInStats);
      prismaMock.practices.groupBy.mockResolvedValue(mockStatusCounts);

      const result = await getUserStats(1);

      expect(result.success).toBe(true);
      expect(result.data.totalPractices).toBe(10);
      expect(result.data.activePractices).toBe(6);
      expect(result.data.completedPractices).toBe(3);
      expect(result.data.totalCheckIns).toBe(45);
      // averageStreak and maxStreak are not calculated from DB (fields don't exist)
      expect(result.data.averageStreak).toBe(0);
      expect(result.data.maxStreak).toBe(0);
    });

    it('should handle missing status counts gracefully', async () => {
      const mockPracticeStats = {
        _count: { id: 5 },
        _min: null,
        _sum: null
      } as any;

      const mockCheckInStats = {
        _count: { id: 0 },
        _avg: null,
        _max: null,
        _min: null,
        _sum: null
      } as any;

      prismaMock.practices.aggregate.mockResolvedValue(mockPracticeStats);
      prismaMock.practice_checkins.aggregate.mockResolvedValue(mockCheckInStats);
      prismaMock.practices.groupBy.mockResolvedValue([]);

      const result = await getUserStats(1);

      expect(result.data.totalPractices).toBe(5);
      expect(result.data.activePractices).toBe(0);
      expect(result.data.completedPractices).toBe(0);
      expect(result.data.totalCheckIns).toBe(0);
      expect(result.data.averageStreak).toBe(0);
      expect(result.data.maxStreak).toBe(0);
    });

    it('should throw error when stats retrieval fails', async () => {
      prismaMock.practices.aggregate.mockRejectedValue(new Error('Database error'));

      await expect(getUserStats(1)).rejects.toThrow('Database error');
      expect(mockLoggerService.error).toHaveBeenCalledWith(
        'Failed to retrieve user practice stats',
        { userId: 1, error: expect.any(Error) }
      );
    });
  });

  describe('Business logic validation', () => {
    it('should handle null values with sensible defaults', async () => {
      const mockPractice = {
        id: 1,
        external_id: 'practice-uuid',
        title: 'Test',
        practice_action: null,
        start_date: null,
        end_date: null,
        duration_days: null,
        frequency_min_days: null,
        frequency_max_days: null,
        session_duration_minutes: null,
        practice_time_periods: [],
        other_context: null,
        status: 'not_started',
        has_resources: false,
        progress_percentage: null,
        first_checkin_at: null,
        theme_color: null,
        created_at: new Date(),
        updated_at: new Date(),
        deleted_at: null,
        users: {
          id: 1,
          external_id: null,
          nickname: null,
          contacts: null,
          user_positions: []
        }
      } as any;

      prismaMock.practices.findUnique.mockResolvedValue(mockPractice);
      prismaMock.comments.groupBy.mockResolvedValue([]);
      prismaMock.entity_tags.findMany.mockResolvedValue([]);
      prismaMock.practice_checkins.groupBy.mockResolvedValue([]);
      prismaMock.entity_resources.findMany.mockResolvedValue([]);

      const result = await findById(1);

      expect(result.data.practiceAction).toBeUndefined();
      expect(result.data.startDate).toBeUndefined();
      expect(result.data.endDate).toBeUndefined();
      expect(result.data.durationDays).toBeUndefined();
      expect(result.data.frequencyMinDays).toBeUndefined();
      expect(result.data.frequencyMaxDays).toBeUndefined();
      expect(result.data.sessionDurationMinutes).toBeUndefined();
      expect(result.data.otherContext).toBeUndefined();
      expect(result.data.progressPercentage).toBe(20); // INITIAL_PROGRESS default
      expect(result.data.checkInCount).toBe(0);
      expect(result.data.themeColor).toBeUndefined();
      expect(result.data.user.name).toBe('Unknown User');
    });

    it('should handle progress_percentage conversion correctly', async () => {
      const mockPractice = {
        id: 1,
        external_id: 'practice-uuid',
        title: 'Test',
        status: 'active',
        progress_percentage: 50.5,
        practice_time_periods: ['morning'],
        has_resources: false,
        theme_color: '#C3EEFF',
        created_at: new Date(),
        updated_at: new Date(),
        deleted_at: null,
        users: { id: 1, external_id: 'user-1', nickname: 'Test', contacts: null, user_positions: [] }
      } as any;

      prismaMock.practices.findUnique.mockResolvedValue(mockPractice);
      prismaMock.comments.groupBy.mockResolvedValue([]);
      prismaMock.entity_tags.findMany.mockResolvedValue([]);
      prismaMock.practice_checkins.groupBy.mockResolvedValue([{ practice_id: 1, _count: { id: 3 } }] as any);
      prismaMock.entity_resources.findMany.mockResolvedValue([]);

      const result = await findById(1);

      expect(result.data.progressPercentage).toBe(50.5);
      expect(typeof result.data.progressPercentage).toBe('number');
    });
  });
});
