import { cohortParticipantCheckinsResponseSchema, sendCohortMessageSchema } from '../../../src/validators/cohort-message.validators';

const response = (externalId: string | null) => ({
  participant: { userId: 77, nickname: '小島', avatar: null },
  practice: { id: 31, externalId, title: '每天寫下一件小事', startDate: null, endDate: null },
  total: 0,
  items: [],
  nextCursor: null
});

describe('cohortParticipantCheckinsResponseSchema', () => {
  // daodao#524：controller 會用這個 schema parse 回應；舊資料的 external_id 若版本位元不符 RFC，不能讓整個打卡抽屜 500
  it('accepts a legacy external id whose UUID version bits are not RFC-compliant', () => {
    const legacy = 'e758984c-0de4-0212-0a10-162c1bae5875';
    expect(cohortParticipantCheckinsResponseSchema.parse(response(legacy)).practice.externalId).toBe(legacy);
  });

  it('keeps a missing external id as null so the client hides the check-in page link', () => {
    expect(cohortParticipantCheckinsResponseSchema.parse(response(null)).practice.externalId).toBeNull();
  });
});

describe('sendCohortMessageSchema (daodao#576 FR-011、FR-023)', () => {
  const base = { practiceId: 31, submissionId: '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b' };

  it('retains the selected comment ID and audience and rejects invalid reply targets', () => {
    const reply = { ...base, body: '回覆', replyToCommentId: 9, replyToVisibility: 'private' };
    expect(sendCohortMessageSchema.parse(reply)).toEqual(reply);
    for (const replyToCommentId of [0, -1, 1.1, '9', null]) {
      expect(sendCohortMessageSchema.safeParse({ ...reply, replyToCommentId }).success).toBe(false);
    }
  });

  it('accepts exactly 5000 characters and rejects 5001', () => {
    expect(sendCohortMessageSchema.safeParse({ ...base, body: 'a'.repeat(5000) }).success).toBe(true);
    expect(sendCohortMessageSchema.safeParse({ ...base, body: 'a'.repeat(5001) }).success).toBe(false);
    expect(sendCohortMessageSchema.safeParse({ ...base, body: '🌱'.repeat(2500) }).success).toBe(true);
    expect(sendCohortMessageSchema.safeParse({ ...base, body: `${'🌱'.repeat(2500)}a` }).success).toBe(false);
  });

  it('rejects a whitespace-only body and trims the rest', () => {
    expect(sendCohortMessageSchema.safeParse({ ...base, body: '  \n ' }).success).toBe(false);
    expect(sendCohortMessageSchema.parse({ ...base, body: '  加油 ' }).body).toBe('加油');
  });

  it('requires practiceId and a UUID submissionId', () => {
    expect(sendCohortMessageSchema.safeParse({ submissionId: base.submissionId, body: 'x' }).success).toBe(false);
    expect(sendCohortMessageSchema.safeParse({ practiceId: 31, body: 'x' }).success).toBe(false);
    expect(sendCohortMessageSchema.safeParse({ ...base, submissionId: 'abc', body: 'x' }).success).toBe(false);
  });

  it('no longer carries a category or template', () => {
    const parsed = sendCohortMessageSchema.parse({ ...base, body: 'x', category: 'encourage', templateId: 3 });
    expect(parsed).toEqual({ ...base, body: 'x' });
  });
});
