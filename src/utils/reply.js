// Route handlers for the careers, quality and reporting modules. Service rows come back in camelCase.
import db from '../config/db.js';
import { view } from '../finance/common.js';
import { sendFile } from '../services/file.service.js';

// Sends { data }, or { data, total, page, ... } for a page of a list.
export const h = (fn, status = 200) => async (req, res) => {
  const result = await fn(req);
  if (result?.pagination) res.status(status).json({ ...result, data: view(result.data) });
  else res.status(status).json({ data: view(result) ?? null });
};
export const made = (fn) => h(fn, 201);
export const waits = (fn) => h(fn, 202); // sent for approval
export const done = (fn) => h(async (req) => { await fn(req); return { done: true }; });
export const file = (fn) => async (req, res) => sendFile(db, res, await fn(req));
export const sendBuffer = (res, name, type, buffer) => res.set({ 'Content-Type': type, 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'private, no-store' }).send(buffer);
export const pdf = (name, fn) => async (req, res) => sendBuffer(res, `${name}.pdf`, 'application/pdf', await fn(req));
// Multipart forms send true and false as words.
export const words = (...keys) => (req, res, next) => { for (const k of keys) if (['true', 'false'].includes(req.body?.[k])) req.body[k] = req.body[k] === 'true'; next(); };
