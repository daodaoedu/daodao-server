import { Router } from 'express';
import { authenticate, requireFormalUser } from '../middleware/auth';
import { BadRequestError } from '../middleware/error.middleware';
import { validate } from '../middleware/validation.middleware';
import { consentSchema, settingsSchema } from '../validators/google-calendar.validator';
import {
  calendarCallback, calendarSettings, connectCalendar, updateCalendar
} from '../controllers/google-calendar.controller';

const router = Router();
router.use(authenticate, requireFormalUser, (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  if (req.method === 'POST' && !req.is('application/json')) return next(new BadRequestError());
  next();
});
router.get('/', calendarSettings);
router.get('/callback', calendarCallback);
router.post('/connect', validate(consentSchema), connectCalendar);
router.patch('/', validate(settingsSchema), updateCalendar);
router.post('/retry', updateCalendar);
router.delete('/', updateCalendar);
export default router;
