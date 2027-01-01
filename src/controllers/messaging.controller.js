import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { out, outAll } from '../utils/rows.js';
import { audit } from '../services/audit.service.js';
import * as s from '../services/messaging.service.js';
import { isUsable } from '../finance/providers/index.js';
import { similarityStatus } from '../services/similarity.service.js';
import { videoStatus } from '../services/videoClass.service.js';
import { channelStatus, readUnsubscribe, recordMarketingConsent } from '../services/notification.service.js';
import { deliver } from './auth.controller.js';

const page = (p) => ({ ...p, data: outAll(p.data) });

export const inbox = async (req, res) => res.json({ ...page(await s.inbox(req.user, req.query)), unread: await s.unreadCount(req.user) });
export const read = async (req, res) => { await s.markRead(req.user, req.params.id); res.json({ message: 'Marked as read' }); };
export const preferences = async (req, res) => res.json({ data: await s.preferences(req.user) });
export const setPreference = async (req, res) => { await s.setPreference(req.user, req.body); res.json({ data: await s.preferences(req.user) }); };
export const consents = async (req, res) => res.json({ data: await s.consents(req.user) });
export const setConsent = async (req, res) => { await s.setConsent(req.user, req.body); res.json({ data: await s.consents(req.user) }); };

export const log = async (req, res) => res.json(page(await s.deliveryLog(req.query)));
export const retry = async (req, res) => { await s.retry(req.user, req.params.id); res.json({ message: 'The message will be sent again' }); deliver(); };
// What outside services are connected. No keys or addresses.
export const integrations = async (req, res) => res.json({ data: [
  ...channelStatus().map(({ channel, ...r }) => ({ service: `messages_${channel}`, ...r, provider: null })), similarityStatus(), videoStatus(),
  ...(await db('payment_providers').orderBy('code').select('code')).map(({ code }) => ({ service: 'payments', connected: isUsable(code), ready: isUsable(code), provider: code })),
] });
export const channels = async (req, res) => res.json({ data: channelStatus() });

export const templates = async (req, res) => res.json({ data: outAll(await db('message_templates').orderBy('name')), variables: s.TEMPLATE_VARIABLES });
export const createTemplate = async (req, res) => res.status(201).json({ message: 'Sent for approval', data: out(await s.createTemplate(req.user, req.body)) });
export const changeTemplate = async (req, res) => res.status(202).json({ message: 'Sent for approval', data: out(await s.changeTemplate(req.user, req.params.id, req.body)) });

export const broadcasts = async (req, res) => res.json({ data: outAll(await s.listBroadcasts(req.user, req.query)) });
export const createBroadcast = async (req, res) => res.status(201).json({ data: out(await s.createBroadcast(req.user, req.body)) });
export const updateBroadcast = async (req, res) => res.json({ data: out(await s.updateBroadcast(req.user, req.params.id, req.body)) });
export const previewAudience = async (req, res) => res.json({ data: await s.previewAudience(req.user, req.body) });
export const submitBroadcast = async (req, res) => res.status(202).json({ message: 'Sent for approval', data: out(await s.submitBroadcast(req.user, req.params.id, req.body.reason)) });
export const cancelBroadcast = async (req, res) => { await s.cancelBroadcast(req.user, req.params.id); res.json({ message: 'Message cancelled' }); };
export const emergency = async (req, res) => { res.status(201).json({ data: out(await s.sendEmergency(req.user, req.body)) }); deliver(); };

// The link in an email only shows a button. Mail scanners open links, and must not unsubscribe people by doing so.
const addressOf = (req) => {
  const address = readUnsubscribe(req.params.address, req.params.signature);
  if (!address) throw new HttpError(404, 'Not found');
  return address;
};
const html = (body) => `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>Email preferences</title><body style="font-family:sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem">${body}</body></html>`;
export const unsubscribePage = async (req, res) => {
  addressOf(req);
  res.type('html').send(html('<h1>Stop these messages?</h1><p>You will no longer receive news about courses, events and offers.</p><form method="post"><button style="padding:.75rem 1.5rem">Stop messages</button></form>'));
};
export const unsubscribe = async (req, res) => {
  const address = addressOf(req);
  await db.transaction(async (trx) => {
    await recordMarketingConsent(trx, address, false, 'unsubscribe link');
    await audit(trx, { ip: req.ip }, 'consent.withdrawn', 'address', null, { after: { purpose: 'marketing' } });
  });
  res.type('html').send(html('<h1>Done</h1><p>You will not receive these messages any more.</p>'));
};
