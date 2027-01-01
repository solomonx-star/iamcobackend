import db from '../config/db.js';
import { out, outAll } from '../utils/rows.js';
import * as s from '../services/support.service.js';
import * as p from '../services/privacy.service.js';
import { deliver } from './auth.controller.js';

const send = async (req, res, id, status = 200) => {
  const t = await s.getTicket(req.user, id);
  res.status(status).json({ data: { ...out(t), messages: outAll(t.messages), ...(t.access ? { access: outAll(t.access) } : {}) } });
  deliver();
};
const then = (fn) => async (req, res) => { await fn(req); await send(req, res, req.params.id); };
const brief = ({ permission, departmentId, ...t }) => t;

export const categories = async (req, res) => res.json({ data: outAll(await db('support_categories').orderBy('sort_order').select('code', 'name', 'confidential', 'due_days')) });
export const create = async (req, res) => send(req, res, await s.createTicket(req.user, req.body), 201);
export const mine = async (req, res) => res.json({ data: outAll(await s.myTickets(req.user)).map(brief) });
export const queue = async (req, res) => { const r = await s.queue(req.user, req.query); res.json({ ...r, data: outAll(r.data).map(brief) }); };
export const get = (req, res) => send(req, res, req.params.id);
export const reply = then((req) => s.reply(req.user, req.params.id, req.body, req.file));
export const file = (req, res) => s.attachment(req.user, req.params.id, req.params.messageId, res);
export const update = then((req) => s.update(req.user, req.params.id, req.body));
export const escalate = then((req) => s.escalate(req.user, req.params.id, req.body.reason));
export const resolve = then((req) => s.resolve(req.user, req.params.id, req.body.resolution));
export const close = then((req) => s.close(req.user, req.params.id));
// These can end the caller's own access, so they answer without reading the case back.
export const assign = async (req, res) => { await s.assign(req.user, req.params.id, req.body.userId); res.json({ message: 'Assigned' }); deliver(); };
export const access = async (req, res) => { await s.setAccess(req.user, req.params.id, req.body.userIds); res.json({ message: 'Access updated' }); deliver(); };

export const publicComplaint = async (req, res) => {
  const reference = req.body.website ? undefined : await s.publicComplaint(req.body, { ip: req.ip, userAgent: req.get('user-agent')?.slice(0, 300) });
  res.status(201).json({ message: 'Thank you. Your message has been received.', data: { reference } });
  deliver();
};

export const myPrivacy = async (req, res) => res.json({ data: outAll(await p.myRequests(req.user)) });
export const askPrivacy = async (req, res) => res.status(201).json({ data: out(await p.createRequest(req.user, req.body)) });
export const myData = async (req, res) => res.attachment('my-data.json').json(await p.myData(req.user));
export const privacyList = async (req, res) => res.json({ data: outAll(await p.listRequests(req.query)) });
export const recordPrivacy = async (req, res) => res.status(201).json({ data: out(await p.recordRequest(req.user, req.body)) });
export const privacyExport = async (req, res) => res.attachment('personal-data.json').json(await p.exportFor(req.user, req.params.id));
export const closePrivacy = async (req, res) => { await p.closeRequest(req.user, req.params.id, req.body); res.json({ message: 'Request closed' }); };
export const requestErasure = async (req, res) => res.status(202).json({ message: 'Sent for approval', data: out(await p.requestErasure(req.user, req.params.id, req.body.reason)) });
