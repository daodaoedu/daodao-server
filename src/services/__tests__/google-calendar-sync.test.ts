import type { google_calendar_events as Mapping } from '../../../generated/prisma';
import * as google from '../google-calendar-client';
import { reconcileCalendar } from '../google-calendar-sync';

jest.mock('../database/prisma.service', () => ({
  prisma: {
    $queryRaw: async () => meetings,
    google_calendar_events: {
      findMany: async () => [...rows],
      upsert: async ({ create }: { create: Mapping }) => {
        rows.push(create);
        return create;
      },
      update: async ({ where, data }: { where: { user_id_subject_calendar_id_session_id: { calendar_id: string } }; data: Partial<Mapping> }) => {
        const row = rows.find(item => item.calendar_id === where.user_id_subject_calendar_id_session_id.calendar_id);
        if (!row) throw new Error('missing mapping');
        return Object.assign(row, data);
      },
      deleteMany: async ({ where }: { where: { event_id: string } }) => {
        rows = rows.filter(row => row.event_id !== where.event_id);
        return { count: 1 };
      }
    }
  }
}));
jest.mock('../google-calendar-client');

const client = jest.mocked(google);
const meeting = {
  id: 12, cohort_id: 9, display_name: '島島讀書會', timezone: 'Asia/Taipei', position: 1,
  starts_at: new Date('2099-01-01T11:00:00Z'), ends_at: new Date('2099-01-01T12:00:00Z'),
  location: '台北', meeting_url: 'https://example.org/meeting'
};
const sync = (calendar = 'primary'): Promise<void> => reconcileCalendar(5, 'sub', calendar, 'access', 'me@example.org');
const events = new Map<string, google.RemoteEvent>();
let rows: Mapping[];
let meetings: typeof meeting[];

beforeEach(() => {
  rows = [];
  meetings = [meeting];
  events.clear();
  client.listCalendars.mockResolvedValue(['primary', 'new'].map(id => ({ id, name: id, primary: id === 'primary' })));
  client.insertEvent.mockImplementation(async (_, calendar, id, body) => {
    if (events.has(id)) throw new Error('duplicate');
    events.set(id, { ...body, etag: calendar });
  });
  client.getEvent.mockImplementation(async (_, _calendar, id) => events.get(id) ?? null);
  client.deleteEvent.mockImplementation(async (_, _calendar, id) => { events.delete(id); });

});

it('writes the member link and absolute times, and repairs manual edits in place', async () => {
  await sync();
  const [id, body] = [...events][0];
  expect(body).toMatchObject({
    summary: '島島讀書會｜第 2 次聚會', location: '台北',
    description: expect.stringMatching(/^https:\/\/example.org\/meeting\nhttps?:\/\/[^/]+\/cohorts\/9$/),
    start: { dateTime: '2099-01-01T11:00:00.000Z', timeZone: 'Asia/Taipei' },
    end: { dateTime: '2099-01-01T12:00:00.000Z', timeZone: 'Asia/Taipei' }
  });
  events.set(id, { ...body, start: { dateTime: '2099-01-01T19:00:00+08:00', timeZone: 'Asia/Taipei' } });
  await sync();
  expect(client.patchEvent).not.toHaveBeenCalled();
  events.set(id, { ...body, summary: '手動修改' });
  await sync();
  expect(client.patchEvent).toHaveBeenCalledWith('access', 'primary', id, expect.objectContaining({ summary: body.summary }), 'primary');
  expect(client.insertEvent).toHaveBeenCalledTimes(1);
});

it('recovers a lost insert acknowledgement before deleting the old copy, even after a failed delete', async () => {
  await sync();
  const firstId = rows[0].event_id;
  client.insertEvent.mockImplementationOnce(async (_, calendar, id, body) => {
    events.set(id, { ...body, etag: calendar });
    throw new Error('timeout');
  });
  await expect(sync('new')).rejects.toThrow('timeout');
  expect(events.has(firstId)).toBe(true);
  expect(client.deleteEvent).not.toHaveBeenCalled();
  client.deleteEvent.mockRejectedValueOnce(new Error('unavailable'));
  await expect(sync('new')).rejects.toThrow('unavailable');
  await sync('new');
  expect(client.insertEvent).toHaveBeenCalledTimes(2);
  expect(events.size).toBe(1);
  expect(events.has(firstId)).toBe(false);
  expect(rows).toEqual([expect.objectContaining({ calendar_id: 'new', confirmed: true })]);
});

it('removes the mapped event once after loss of membership, without touching unrelated events', async () => {
  await sync();
  events.set('other', { etag: 'private' });
  meetings = [];
  await sync();
  await sync();
  expect([...events.keys()]).toEqual(['other']);
  expect(client.deleteEvent).toHaveBeenCalledTimes(1);
  expect(client.getEvent).not.toHaveBeenCalledWith('access', 'primary', 'other');
});

it('does not modify an unverifiable event on update or removal', async () => {
  await sync();
  events.set(rows[0].event_id, { etag: 'foreign' });
  await expect(sync()).rejects.toThrow('Unverified');
  meetings = [];
  await expect(sync()).rejects.toThrow('Unverified');
  expect(client.deleteEvent).not.toHaveBeenCalled();
  expect(client.patchEvent).not.toHaveBeenCalled();
});

it('checks ownership of both destinations and reports lost permission', async () => {
  await expect(sync('shared')).rejects.toThrow('Calendar unavailable');
  expect(events.size).toBe(0);
  await sync();
  client.listCalendars.mockResolvedValue([{ id: 'new', name: 'new', primary: true }]);
  await expect(sync('new')).rejects.toThrow('Previous calendar unavailable');
  expect(client.deleteEvent).not.toHaveBeenCalled();
  expect(client.getEvent).not.toHaveBeenCalled();
});

it('stops a slow reconcile before issuing a write after the lock deadline', async () => {
  await sync();
  const deadline = Date.now() + 5000;
  client.getEvent.mockImplementationOnce(async (_, _calendar, id) => {
    jest.spyOn(Date, 'now').mockReturnValue(deadline);
    return { ...events.get(id), etag: 'changed', summary: 'manual edit' };
  });
  await expect(reconcileCalendar(5, 'sub', 'primary', 'access', 'me@example.org', deadline)).rejects.toThrow('deadline');
  expect(client.patchEvent).not.toHaveBeenCalled();
});

it('preserves a shortened event that finished before cleanup after a lost response', async () => {
  await sync();
  const id = rows[0].event_id;
  meetings = [{ ...meeting, ends_at: new Date('2099-01-01T11:30:00Z') }];
  client.patchEvent.mockImplementationOnce(async (_, calendar, key, body) => {
    events.set(key, { ...body, etag: calendar });
    throw new Error('response lost');
  });
  await expect(sync()).rejects.toThrow('response lost');
  meetings = [];
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2099-01-01T11:31:00Z'));
  try {
    await sync();
    expect(client.deleteEvent).not.toHaveBeenCalled();
    expect(events.has(id)).toBe(true);
  } finally {
    jest.restoreAllMocks();
  }
});
