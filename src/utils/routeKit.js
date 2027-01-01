// Small helpers for route files. Services take (actor, ...) and return rows; these turn them into answers.
import db from '../config/db.js';
import { view } from '../finance/common.js';
import { upload } from '../middlewares/upload.js';
import { sendFile } from '../services/file.service.js';
import { sendQueued } from '../services/notification.service.js';
import HttpError from './httpError.js';
import logger from './logger.js';
import { toCsv } from './rows.js';

const respond = (fn, status) => async (req, res) => {
  const result = await fn(req.user, req);
  if (result?.pagination) res.status(status).json({ ...result, data: view(result.data) });
  else res.status(status).json({ data: view(result) ?? null });
  if (req.method !== 'GET' && process.env.SMTP_HOST) sendQueued().catch((err) => logger.error(err.stack));
};
export const ok = (fn) => respond(fn, 200);
export const made = (fn) => respond(fn, 201);
export const waits = (fn) => respond(fn, 202); // sent to someone else for approval
export const done = (fn) => respond(async (user, req) => { await fn(user, req); return { done: true }; }, 200);
// For a service that returns a file id after checking the actor may open it.
export const file = (fn) => async (req, res) => sendFile(db, res, await fn(req.user, req));
// For a service that returns { columns, rows }. Column names are the spreadsheet's headings.
export const csv = (name, fn) => async (req, res) => {
  const { columns, rows } = await fn(req.user, req);
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}.csv"`, 'Cache-Control': 'private, no-store' }).send(toCsv(rows, columns));
};
// Uploads with a structured body send the JSON in a field called data, next to the file.
export const withFile = [upload.single('file'), (req, res, next) => {
  if (typeof req.body?.data !== 'string') return next();
  try { req.body = JSON.parse(req.body.data); } catch { throw new HttpError(400, 'data must be valid JSON'); }
  return next();
}];
// Lets through anyone holding at least one of these permissions. Services check the campus and department.
export const needAny = (...permissions) => (req, res, next) =>
  (req.user.grants.some((g) => permissions.some((p) => g.permissions.includes(p))) ? next() : res.status(403).json({ message: 'Access denied' }));
