import type { Request } from 'express';
import { asyncHandler, UnauthorizedError, ServiceUnavailableError } from '../middleware/error.middleware';
import { beginCalendar, changeCalendar, finishCalendar, readCalendar } from '../services/google-calendar.service';
import { createSuccessResponse } from '../utils/response-helper';
import { calendarStateSchema } from '../validators/google-calendar.validator';

/** Only authenticated platform accounts can act on a calendar. */
function userId(req: Request): number {
  if (!req.user || req.isTemporary) throw new UnauthorizedError();
  return req.user.id;
}

export const calendarSettings = asyncHandler(async (req, res) => {
  res.json(createSuccessResponse(calendarStateSchema.parse(await readCalendar(userId(req)))));
});

export const connectCalendar = asyncHandler(async (req, res) => {
  res.json(createSuccessResponse(await beginCalendar(userId(req))));
});

/** Neither the authorization code nor raw provider errors enter the product URL. */
export const calendarCallback = asyncHandler(async (req, res) => {
  if (!process.env.FRONTEND_URL) throw new ServiceUnavailableError();
  const { state, code, error } = req.query;
  const ok = typeof state === 'string' && await finishCalendar(
    userId(req), state, !error && typeof code === 'string' ? code : undefined
  );
  const target = new URL('/settings/calendar', process.env.FRONTEND_URL);
  target.searchParams.set('calendar', ok ? 'success' : 'error');
  res.set('Referrer-Policy', 'no-referrer').redirect(target.href);
});

export const updateCalendar = asyncHandler(async (req, res) => {
  const change = req.method === 'DELETE' ? 'unlink' : req.method === 'POST' ? 'retry' : req.body;
  await changeCalendar(userId(req), change);
  res.json(createSuccessResponse({ ok: true }));
});
