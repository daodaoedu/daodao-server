/**
 * Regression（daodaoedu/daodao-server#276、#277）：admin 的 raw SQL 原本把值拼進 SQL 字串再交給
 * $queryRawUnsafe / $executeRawUnsafe。這裡不管 service 用哪個 Prisma API，只看送到資料庫的
 * 「SQL 文字」與「bind 參數」：外部值必須出現在參數裡，不能出現在 SQL 文字裡。
 */
import { Prisma } from '../../../generated/prisma';
import { quoteIdentifier } from '../../utils/sql-identifier';

const calls: Array<{ text: string; values: unknown[] }> = [];
const results: unknown[] = [];

/** Normalise tagged-template, Prisma.Sql and *Unsafe(string, ...params) calls into text + params. */
const record = (...args: unknown[]): Promise<unknown> => {
  const [first, ...rest] = args;
  if (typeof first === 'string') {
    calls.push({ text: first, values: rest });
  } else if (!Array.isArray(first) && first && typeof first === 'object' && 'sql' in first && 'values' in first) {
    const sql = first as { sql: string; values: unknown[] };
    calls.push({ text: sql.sql, values: sql.values });
  } else {
    const sql = Prisma.sql(first as TemplateStringsArray, ...rest);
    calls.push({ text: sql.sql, values: sql.values });
  }
  return Promise.resolve(results.length > 0 ? results.shift() : []);
};

jest.mock('../database/prisma.service', () => ({
  prisma: {
    $queryRaw: (...a: unknown[]) => record(...a),
    $executeRaw: (...a: unknown[]) => record(...a),
    $queryRawUnsafe: (...a: unknown[]) => record(...a),
    $executeRawUnsafe: (...a: unknown[]) => record(...a),
  },
}));

import adminEventsService from '../admin-events.service';
import adminLearningService from '../admin-learning.service';

beforeEach(() => {
  calls.length = 0;
  results.length = 0;
});

describe('bulkIssueCertificate sends user IDs as bind parameters (#277)', () => {
  it('keeps a hostile ID out of the SQL text', async () => {
    const hostile = "2, 1, NOW(), 'valid'), (3";
    results.push(2);
    await adminLearningService.bulkIssueCertificate([1, hostile as unknown as number], 9);

    expect(calls).toHaveLength(1);
    expect(calls[0].text).toContain('INSERT INTO certificates');
    expect(calls[0].text).not.toContain(hostile);
    expect(calls[0].values).toEqual(expect.arrayContaining([[1, hostile], 9]));
  });

  it('does not touch the database for an empty list', async () => {
    await expect(adminLearningService.bulkIssueCertificate([], 9)).resolves.toEqual({ issued: 0 });
    expect(calls).toHaveLength(0);
  });
});

describe('generateFromTemplate passes the recurrence interval as a parameter (#276)', () => {
  it('binds the monthly interval instead of writing it into the INSERT/UPDATE', async () => {
    const start = new Date('2027-01-08T00:00:00.000Z');
    results.push(
      [{ id: 3, name: 'Monthly sync', frequency: 'monthly', template_data: null }],
      [{ id: 41 }],
      [],
      [{
        id: 41, title: 'Monthly sync', description: '', start_at: start, end_at: start,
        location: '', max_capacity: 0, is_recurring: true, rsvp_count: 0n, waitlist_count: 0n, attended_count: 0n,
      }],
    );

    const event = await adminEventsService.generateFromTemplate(3);

    expect(event.id).toBe(41);
    const writes = calls.filter((c) => /INSERT INTO admin_events|UPDATE event_templates/.test(c.text));
    expect(writes).toHaveLength(2);
    for (const write of writes) {
      expect(write.text).not.toContain('1 month');
      expect(write.values).toContain('1 month');
    }
  });
});

describe('listEvents status filter (#276)', () => {
  it.each([
    ['upcoming', 'e.start_at > NOW()'],
    ['past', 'e.start_at <= NOW()'],
  ] as const)('filters %s events without bind values', async (status, condition) => {
    await adminEventsService.listEvents({ status });
    expect(calls[0].text).toContain(condition);
    expect(calls[0].values).toEqual([]);
  });

  it('returns all events when no status is given', async () => {
    await adminEventsService.listEvents();
    expect(calls[0].text).not.toMatch(/start_at\s*(>|<=)\s*NOW\(\)/);
  });
});

describe('quoteIdentifier', () => {
  it('doubles embedded quotes so a table name cannot close the identifier', () => {
    expect(quoteIdentifier('users')).toBe('"users"');
    expect(quoteIdentifier('x"; DROP TABLE users; --')).toBe('"x""; DROP TABLE users; --"');
  });

  it('rejects empty identifiers', () => {
    expect(() => quoteIdentifier('')).toThrow('Invalid SQL identifier');
  });
});
