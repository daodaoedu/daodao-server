/** Opt-in replay against a task-owned PostgreSQL instance, with only Google mocked. */
import { randomUUID } from 'node:crypto';
import { prisma } from '../database/prisma.service';
import { cohortService } from '../cohort.service';
import { createCohortSchema } from '../../validators/cohort.validators';
import * as google from '../google-calendar-client';
import { reconcileCalendar } from '../google-calendar-sync';

jest.mock('../google-calendar-client');
const client = jest.mocked(google);
const suite = process.env.RUN_CALENDAR_POSTGRES === '1' ? describe : describe.skip;

suite('Google Calendar membership and event identity', () => {
  const marker = randomUUID();
  let role = 0;
  let user = 0;
  let org = 0;
  let program = 0;
  let cohort = 0;
  const sync = (): Promise<void> => reconcileCalendar(user, 'sub', 'primary', 'access', 'me@example.org');
  beforeAll(async () => {
    const target = new URL(process.env.DATABASE_URL ?? '');
    if (target.host !== '127.0.0.1:56344' || target.pathname !== '/sync_test') throw new Error('Disposable calendar DB only');
    role = (await prisma.roles.create({ data: { name: marker } })).id;
    user = (await prisma.users.create({ data: { role_id: role, mongo_id: marker, tag_list: [] } })).id;
    org = (await prisma.organization.create({ data: { name: marker } })).id;
    await prisma.organization_members.create({ data: { user_id: user, organization_id: org } });
    program = (await prisma.programs.create({ data: { name: marker, organization_id: org } })).id;
  }, 30000);

  afterAll(async () => {
    if (user) {
      await prisma.google_calendar_events.deleteMany({ where: { user_id: user } });
      await prisma.$executeRaw`DELETE FROM audit_logs WHERE admin_id = ${user}`;
    }
    if (cohort) {
      await prisma.cohort_enrollments.deleteMany({ where: { cohort_id: cohort } });
      await prisma.chat_rooms.deleteMany({ where: { cohort_id: cohort } });
      await prisma.cohort_sessions.deleteMany({ where: { cohort_id: cohort } });
      await prisma.cohorts.delete({ where: { id: cohort } });
    }
    if (program) await prisma.programs.delete({ where: { id: program } });
    if (org) {
      await prisma.organization_members.deleteMany({ where: { organization_id: org } });
      await prisma.organization.delete({ where: { id: org } });
    }
    if (user) await prisma.users.delete({ where: { id: user } });
    if (role) await prisma.roles.delete({ where: { id: role } });
    await prisma.$disconnect();
  }, 30000);

  it('filters joined, valid, unfinished meetings, preserves event ID on edit and removes only live copies on exit', async () => {
    client.listCalendars.mockResolvedValue([{ id: 'primary', name: 'mine', primary: true }]);
    const session = { sessionDate: '2099-06-01', startTime: '18:00', endTime: '19:00' };
    const sessions = [session, { ...session, startTime: null }, { ...session, sessionDate: '2020-01-01' }, { ...session, endTime: '17:00' }];
    const created = await cohortService.create(program, createCohortSchema.parse({
      slug: 'calendar', displayName: '島島讀書會', startDate: '2020-01-01', endDate: '2099-12-31',
      interactionModes: ['sync'], timezone: 'Asia/Taipei', status: 'published', sessions
    }), user);
    cohort = created.id;
    const enrollment = await prisma.cohort_enrollments.create({ data: { user_id: user, cohort_id: cohort, status: 'invited' } });
    await sync();
    expect(client.insertEvent).not.toHaveBeenCalled();
    await prisma.cohort_enrollments.update({ where: { id: enrollment.id }, data: { status: 'joined' } });
    await sync();
    expect(client.insertEvent).toHaveBeenCalledTimes(1);
    const [, , eventId, body] = client.insertEvent.mock.calls[0];
    expect(body.start.dateTime).toBe('2099-06-01T10:00:00.000Z');
    client.getEvent.mockResolvedValue({ ...body, etag: 'original' });
    const edited = await cohortService.update(program, cohort, { sessions: [{ ...session, startTime: '17:30' }, ...sessions.slice(1)] }, user);
    expect(edited.sessions.map(row => row.id)).toEqual(created.sessions.map(row => row.id));
    await sync();
    expect(client.patchEvent).toHaveBeenCalledWith('access', 'primary', eventId,
      expect.objectContaining({ start: { dateTime: '2099-06-01T09:30:00.000Z', timeZone: 'Asia/Taipei' } }), 'original');
    // Moving a single occurrence past its neighbour also changes its array position.
    const moved = await cohortService.update(program, cohort, {
      sessions: [sessions[1], { ...session, sessionDate: '2099-06-03' }, ...sessions.slice(2)]
    }, user);
    expect(moved.sessions[1].id).toBe(created.sessions[0].id);
    await sync();
    expect(client.insertEvent).toHaveBeenCalledTimes(1);
    expect(client.patchEvent).toHaveBeenLastCalledWith('access', 'primary', eventId,
      expect.objectContaining({ start: { dateTime: '2099-06-03T10:00:00.000Z', timeZone: 'Asia/Taipei' } }), 'original');
    // A successful PATCH can lose its response. Retry after the old end must still identify that copy.
    await prisma.google_calendar_events.updateMany({
      where: { user_id: user, event_id: eventId }, data: { ends_at: new Date('2020-01-01') }
    });
    const lastPatch = client.patchEvent.mock.calls[client.patchEvent.mock.calls.length - 1];
    client.getEvent.mockResolvedValue({ ...lastPatch[3], etag: 'after-patch' });
    await sync();
    expect(client.insertEvent).toHaveBeenCalledTimes(1);
    expect(await prisma.google_calendar_events.findFirstOrThrow({ where: { user_id: user } }))
      .toMatchObject({ event_id: eventId, ends_at: new Date('2099-06-03T11:00:00Z') });
    // Losing the response again, then leaving before retry, must still clean up the extended event.
    await cohortService.update(program, cohort, {
      sessions: [sessions[1], { ...session, sessionDate: '2099-06-04' }, ...sessions.slice(2)]
    }, user);
    client.patchEvent.mockImplementationOnce(async (_token, _calendar, _id, body) => {
      client.getEvent.mockResolvedValue({ ...body, etag: 'after-extension' });
      throw new Error('lost update response');
    });
    await expect(sync()).rejects.toThrow('lost update response');
    // Simulate passing the previous June 3 end without waiting for wall time.
    await prisma.google_calendar_events.updateMany({
      where: { user_id: user, ends_at: new Date('2099-06-03T11:00:00Z') },
      data: { ends_at: new Date('2020-01-01') }
    });
    await prisma.google_calendar_events.create({ data: {
      user_id: user, subject: 'sub', calendar_id: 'primary', session_id: created.sessions[2].id,
      event_id: 'history', confirmed: true, ends_at: new Date('2020-01-01')
    } });
    await prisma.cohort_enrollments.update({ where: { id: enrollment.id }, data: { status: 'exited' } });
    await sync();
    await sync();
    expect(client.deleteEvent).toHaveBeenCalledTimes(1);
    expect(client.deleteEvent).toHaveBeenCalledWith('access', 'primary', eventId, 'after-extension');
    expect(await prisma.google_calendar_events.findMany({ where: { user_id: user } })).toEqual([expect.objectContaining({ event_id: 'history' })]);
  }, 60000);
});
