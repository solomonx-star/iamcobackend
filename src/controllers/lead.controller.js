import db from '../config/db.js';
import { out, outAll } from '../utils/rows.js';
import * as s from '../services/lead.service.js';
import { deliver } from './auth.controller.js';

const send = async (req, res, status = 200) => {
  const l = await s.getLead(req.user, req.params.id);
  res.status(status).json({ data: { ...out(l), activities: outAll(l.activities) } });
};
const then = (fn, notify) => async (req, res) => { await fn(req); await send(req, res); if (notify) deliver(); };

// The reply is the same for a new person, a known person and a robot that filled in the hidden field.
export const publicEnquiry = async (req, res) => {
  if (!req.body.website) await s.receiveEnquiry(req.body, { ip: req.ip, userAgent: req.get('user-agent')?.slice(0, 300) });
  res.status(201).json({ message: 'Thank you. We have received your enquiry and will contact you.' });
  deliver();
};
export const list = async (req, res) => { const p = await s.listLeads(req.user, req.query); res.json({ ...p, data: outAll(p.data) }); };
export const get = (req, res) => send(req, res);
export const create = async (req, res) => { req.params.id = await s.createLead(req.user, req.body); await send(req, res, 201); };
export const update = then((req) => s.updateLead(req.user, req.params.id, req.body));
export const stage = then((req) => s.setStage(req.user, req.params.id, req.body));
export const activity = then((req) => s.addActivity(req.user, req.params.id, req.body));
export const assign = then((req) => s.assign(req.user, req.params.id, req.body.userId), true);
export const message = async (req, res) => { res.json({ data: await s.sendTemplate(req.user, req.params.id, req.body) }); deliver(); };
export const merge = async (req, res) => { await s.merge(req.user, req.params.id, req.body.intoId); req.params.id = req.body.intoId; await send(req, res); };
export const stats = async (req, res) => {
  const { totals, ...rest } = await s.stats(req.user, req.query);
  res.json({ data: { ...Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, Array.isArray(v) ? outAll(v) : v])), totals: out(totals) } });
};
export const exportCsv = async (req, res) => res.type('text/csv').attachment('enquiries.csv').send(await s.exportLeads(req.user, req.query));
export const campaigns = async (req, res) => res.json({ data: outAll(await db('campaigns').orderBy('created_at', 'desc')) });
export const saveCampaign = async (req, res) => res.status(req.params.id ? 200 : 201).json({ data: out(await s.saveCampaign(req.user, req.params.id, req.body)) });
