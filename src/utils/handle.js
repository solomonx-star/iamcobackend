import { sendQueued } from '../services/notification.service.js';
import logger from './logger.js';

// Turns a service call into a route handler that answers { data }. `notifies` sends the emails the call queued.
export const handle = (fn, { status = 200, notifies = false } = {}) => async (req, res) => {
  const data = await fn(req.user, req);
  res.status(status).json({ data: data ?? null });
  if (notifies && process.env.SMTP_HOST) sendQueued().catch((err) => logger.error(err.stack));
};
