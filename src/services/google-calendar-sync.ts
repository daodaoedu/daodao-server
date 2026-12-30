import { createHash, randomBytes } from 'node:crypto';
import type { google_calendar_events as Mapping } from '../../generated/prisma';
import { prisma } from './database/prisma.service';
import {
  deleteEvent, getEvent, GoogleCalendarError, insertEvent, listCalendars, patchEvent,
  type CalendarEvent, type RemoteEvent
} from './google-calendar-client';

type Meeting = {
  id: number; cohort_id: number; display_name: string; position: number;
  timezone: string; starts_at: Date; ends_at: Date; location: string | null; meeting_url: string | null;
};

/** Interpret both wall clocks on the session date, in the cohort's zone.
 * EXISTS prevents multiple invitations from duplicating a joined user's sessions. */
function upcomingMeetings(userId: number): Promise<Meeting[]> {
  return prisma.$queryRaw<Meeting[]>`
    SELECT * FROM (
      SELECT s.id, s.cohort_id, s.position, c.display_name, c.timezone, c.location, c.meeting_url,
        (s.session_date + s.start_time) AT TIME ZONE c.timezone AS starts_at,
        (s.session_date + s.end_time) AT TIME ZONE c.timezone AS ends_at
      FROM cohort_sessions s
      JOIN cohorts c ON c.id = s.cohort_id
      JOIN programs p ON p.id = c.program_id
      WHERE c.status = 'published' AND c.deleted_at IS NULL AND c.archived_at IS NULL
        AND p.archived_at IS NULL AND p.deleted_at IS NULL
        AND EXISTS (SELECT 1 FROM cohort_enrollments e WHERE e.cohort_id = c.id
          AND e.user_id = ${userId} AND e.status = 'joined')
        AND s.start_time < s.end_time
    ) eligible
    WHERE ends_at > NOW() AND starts_at < ends_at
    ORDER BY ends_at, id`;
}

/** Bind the private marker to the durable association without disclosing account identifiers. */
function marker(row: Mapping): string {
  return createHash('sha256').update(JSON.stringify([
    row.user_id, row.subject, row.calendar_id, row.session_id, row.event_id
  ])).digest('hex');
}

/** Only address a mapped event. A missing/mismatched marker is never permission to overwrite. */
async function readOwned(token: string, row: Mapping): Promise<RemoteEvent | null> {
  const remote = await getEvent(token, row.calendar_id, row.event_id);
  if (remote && remote.extendedProperties?.private?.daodaoId !== marker(row)) {
    throw new Error('Unverified Google calendar event');
  }
  return remote;
}

/** Session rows carry no separate title. Use the member-visible name and occurrence number. */
function eventBody(meeting: Meeting, row: Mapping): CalendarEvent {
  const url = new URL(`/cohorts/${meeting.cohort_id}`, process.env.FRONTEND_URL || 'https://app.daodao.so');
  return {
    summary: `${meeting.display_name}｜第 ${meeting.position + 1} 次聚會`,
    location: meeting.location || meeting.meeting_url || '',
    description: [meeting.meeting_url, url.href].filter(Boolean).join('\n'),
    start: { dateTime: meeting.starts_at.toISOString(), timeZone: meeting.timezone },
    end: { dateTime: meeting.ends_at.toISOString(), timeZone: meeting.timezone },
    extendedProperties: { private: { daodaoId: marker(row) } }
  };
}

/** Google can serialize the same instant with a local offset and omit an empty location. */
function matches(remote: RemoteEvent, body: CalendarEvent): boolean {
  return remote.summary === body.summary && remote.description === body.description
    && (remote.location ?? '') === body.location
    && remote.start?.timeZone === body.start.timeZone && remote.end?.timeZone === body.end.timeZone
    && Date.parse(remote.start.dateTime ?? '') === Date.parse(body.start.dateTime)
    && Date.parse(remote.end.dateTime ?? '') === Date.parse(body.end.dateTime);
}

/** Caller serializes account changes. Each reservation commits BEFORE its Google write,
 * so retries after a lost response can rediscover exactly that copy without listing events. */
export async function reconcileCalendar(
  userId: number, subject: string, calendarId: string, accessToken: string, email: string, deadline = Infinity
): Promise<void> {
  const checkDeadline = (): void => {
    if (Date.now() >= deadline) throw new Error('Calendar reconciliation deadline exceeded');
  };
  checkDeadline();
  const owned = new Set((await listCalendars(accessToken, email)).map(calendar => calendar.id));
  if (!owned.has(calendarId)) throw new Error('Calendar unavailable');
  const meetings = await upcomingMeetings(userId);
  const account = { user_id: userId, subject };
  const mappings = prisma.google_calendar_events;
  // A reschedule can succeed remotely before our ends_at update commits.
  // Recover its original destination ID even if the previous end has passed.
  const existing = await mappings.findMany({ where: {
    ...account, OR: [
      { ends_at: { gt: new Date() } },
      { calendar_id: calendarId, session_id: { in: meetings.map(meeting => meeting.id) } }
    ]
  } });
  const destination = new Map(existing.filter(row => row.calendar_id === calendarId).map(row => [row.session_id, row]));
  const wanted = new Set(meetings.map(meeting => meeting.id));

  for (const meeting of meetings) {
    if (meeting.ends_at.getTime() <= Date.now()) continue;
    const key = { ...account, calendar_id: calendarId, session_id: meeting.id };
    const where = { user_id_subject_calendar_id_session_id: key };
    let row = destination.get(meeting.id);
    checkDeadline();
    const remote = row ? await readOwned(accessToken, row) : null;
    if (!row || (!remote && row.confirmed)) {
      // Google can retain a tombstone after manual deletion. Reuse pending IDs only.
      const reservation = { event_id: randomBytes(16).toString('hex'), ends_at: meeting.ends_at, confirmed: false };
      row = await mappings.upsert({ where, create: { ...key, ...reservation }, update: reservation });
    }
    const body = eventBody(meeting, row);
    checkDeadline();
    if (!remote) {
      await insertEvent(accessToken, calendarId, row.event_id, body);
    } else if (!matches(remote, body)) {
      // Keep the copy discoverable if Google accepts an extension but loses the
      // response and the member leaves or switches calendars before retry.
      if (meeting.ends_at.getTime() !== row.ends_at.getTime()) {
        const latestEnd = meeting.ends_at > row.ends_at ? meeting.ends_at : row.ends_at;
        await mappings.update({ where, data: { confirmed: false, ends_at: latestEnd } });
        checkDeadline();
      }
      await patchEvent(accessToken, calendarId, row.event_id, body, remote.etag);
    }
    if (!row.confirmed || row.ends_at.getTime() !== meeting.ends_at.getTime()) {
      await mappings.update({ where, data: { confirmed: true, ends_at: meeting.ends_at } });
    }
  }

  // Only after all new copies are confirmed may we remove old destinations or exited meetings.
  for (const row of existing) {
    if (row.ends_at.getTime() <= Date.now() || (row.calendar_id === calendarId && wanted.has(row.session_id))) continue;
    if (!owned.has(row.calendar_id)) throw new Error('Previous calendar unavailable');
    checkDeadline();
    const remote = await readOwned(accessToken, row);
    checkDeadline();
    if (remote) {
      // An unconfirmed extension may not have reached Google. In that case
      // the original, now historical copy must remain on its calendar.
      if (!row.confirmed) {
        const end = Date.parse(remote.end?.dateTime ?? '');
        if (!Number.isFinite(end)) throw new Error('Cannot verify pending event end');
        if (end <= Date.now()) {
          await mappings.update({
            where: { user_id_subject_calendar_id_session_id: {
              ...account, calendar_id: row.calendar_id, session_id: row.session_id
            } },
            data: { ends_at: new Date(end), confirmed: true }
          });
          continue;
        }
      }
      await deleteEvent(accessToken, row.calendar_id, row.event_id, remote.etag);
    }
    await mappings.deleteMany({ where: { ...account, calendar_id: row.calendar_id, event_id: row.event_id, session_id: row.session_id } });
  }
}

export type RemovalSummary = { deleted: number; ended: number; skipped: number; failed: number; statuses: number[] };

/** Unlink and account deletion remove Dao Dao copies that have not ended yet, so a later relink
 * cannot duplicate them. Ended copies stay as history. The same marker and If-Match proof as
 * reconciliation applies: an event lacking our marker or changed since the read (412) is skipped.
 * Never throws; every Google failure is counted so the caller can still revoke and delete rows. */
export async function removeUpcomingEvents(
  accessToken: string, rows: Mapping[], deadline = Date.now() + 60_000
): Promise<RemovalSummary> {
  const summary: RemovalSummary = { deleted: 0, ended: 0, skipped: 0, failed: 0, statuses: [] };
  const fail = (status: number): void => {
    summary.failed++;
    if (!summary.statuses.includes(status)) summary.statuses.push(status);
  };
  for (const row of rows) {
    // A pending row may hold an extension that reached Google, so its remote end decides.
    if (row.confirmed && row.ends_at.getTime() <= Date.now()) { summary.ended++; continue; }
    if (Date.now() >= deadline) { fail(504); continue; }
    let remote: RemoteEvent | null;
    try {
      remote = await readOwned(accessToken, row);
    } catch (error) {
      if (error instanceof GoogleCalendarError) fail(error.status);
      else summary.skipped++;
      continue;
    }
    if (!remote) continue;
    const remoteEnd = Date.parse(remote.end?.dateTime ?? '');
    const end = Number.isFinite(remoteEnd) ? remoteEnd : row.ends_at.getTime();
    if (end <= Date.now()) { summary.ended++; continue; }
    try {
      await deleteEvent(accessToken, row.calendar_id, row.event_id, remote.etag);
      summary.deleted++;
    } catch (error) {
      const status = error instanceof GoogleCalendarError ? error.status : 502;
      if (status === 412) summary.skipped++;
      else if (status === 404 || status === 410) continue;
      else fail(status);
    }
  }
  return summary;
}
