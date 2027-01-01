import { createHmac } from 'crypto';
import nodemailer from 'nodemailer';
import db from '../config/db.js';
import { sameText } from '../utils/crypto.js';
import logger from '../utils/logger.js';

const MAX_ATTEMPTS = 5;

// ---- Providers ----

let transport;
const email = {
  isReady: () => Boolean(process.env.SMTP_HOST),
  send: async (n) => {
    transport ??= nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: process.env.SMTP_SECURE === 'true',
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD } : undefined,
    });
    const link = n.category === 'marketing' ? unsubscribeUrl(n.recipient) : null;
    const info = await transport.sendMail({
      from: process.env.SMTP_FROM, to: n.recipient, subject: n.subject,
      text: link ? `${n.body}\n\nTo stop these messages: ${link}` : n.body,
      ...(link ? { headers: { 'List-Unsubscribe': `<${link}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } } : {}),
    });
    return info.messageId;
  },
};
// The College has no SMS or WhatsApp Business account yet. To add one, register it here:
//   registerProvider('sms', { isReady: () => Boolean(process.env.SMS_KEY), send: async (n) => 'provider reference' })
const providers = { email };
export const registerProvider = (channel, provider) => { providers[channel] = provider; };
export const channelReady = (channel) => channel === 'in_app' || Boolean(providers[channel]?.isReady());
export const channelStatus = () => ['email', 'in_app', 'sms', 'whatsapp'].map((channel) => ({ channel, ready: channelReady(channel), connected: channel === 'in_app' || channel in providers }));

// ---- Consent ----

const signAddress = (a) => createHmac('sha256', process.env.JWT_SECRET).update(`unsubscribe:${a.toLowerCase()}`).digest('base64url');
export const unsubscribeUrl = (a) =>
  `${(process.env.PUBLIC_API_URL || '').replace(/\/$/, '')}/api/v1/notifications/unsubscribe/${Buffer.from(a).toString('base64url')}/${signAddress(a)}`;
export const readUnsubscribe = (encoded, signature) => {
  const address = Buffer.from(encoded, 'base64url').toString('utf8');
  return sameText(signAddress(address), signature) ? address : null;
};

export const recordMarketingConsent = (trx, address, granted, source, recordedBy = null) =>
  trx('consent_records').insert({ purpose: 'marketing', address, granted, source, recorded_by: recordedBy });
export const hasMarketingConsent = async (conn, address) =>
  Boolean((await conn('consent_records').where({ purpose: 'marketing', address }).orderBy('id', 'desc').first('granted'))?.granted);

// ---- Queueing ----

// Returns why a message may not go out, or null. Checked again just before sending, because people change their minds.
const blockedBy = async (conn, { userId, address, category }) => {
  const c = await conn('message_categories').where({ code: category }).first();
  if (c.needs_consent && !(await hasMarketingConsent(conn, address))) return 'No consent for this kind of message';
  if (c.can_opt_out && userId) {
    const p = await conn('notification_preferences').where({ user_id: userId, category }).first('email');
    if (p && !p.email) return 'Opted out';
  }
  return null;
};

// Codes sent before categories existed are recognised by their template.
const categoryOf = (template, category) => category ?? (['verify_email', 'reset_password'].includes(template) ? 'security' : 'service');

const queue = async (trx, { userId = null, address, template, subject, body, category, channel = 'email', broadcastId = null }) => {
  const reason = channel === 'in_app' ? null : await blockedBy(trx, { userId, address, category });
  const q = trx('notifications').insert({
    user_id: userId, recipient: address, template, subject, body, category, channel, broadcast_id: broadcastId,
    status: reason ? 'suppressed' : channel === 'in_app' ? 'sent' : 'queued', last_error: reason, sent_at: channel === 'in_app' ? trx.fn.now() : null,
  });
  if (broadcastId) q.onConflict().ignore();
  await q;
};

// Queued with the change that caused it. sendQueued() delivers after that change is saved.
// Every message also shows in the person's inbox, except codes. Categories are in message_categories.
export const notify = async (trx, userId, template, subject, body, { category } = {}) => {
  const user = await trx('users').where({ id: userId }).first('id', 'email');
  if (user) await queue(trx, { userId: user.id, address: user.email, template, subject, body, category: categoryOf(template, category) });
};

export const notifyPerson = async (trx, personId, ...rest) => {
  const user = await trx('users').where({ person_id: personId }).first('id');
  if (user) await notify(trx, user.id, ...rest);
};

// By text message, to a number. Only used for codes.
export const notifyPhone = (trx, userId, phone, template, subject, body) =>
  queue(trx, { userId, address: phone, template, subject, body, category: 'security', channel: 'sms' });

// For people without an account, such as enquirers.
export const notifyAddress = (trx, address, template, subject, body, { category = 'service' } = {}) =>
  queue(trx, { address, template, subject, body, category });

// One message to many people. Each is { userId, address, firstName }.
export const queueBroadcast = async (trx, b, people) => {
  for (const p of people) {
    const vars = { firstName: p.firstName };
    await queue(trx, {
      userId: p.userId, address: p.address, template: 'broadcast', subject: render(b.subject, vars), body: render(b.body, vars),
      category: b.category, channel: b.channel, broadcastId: b.id,
    });
  }
};

// ---- Templates ----

export const placeholders = (s) => [...s.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]);
export const render = (s, vars) => s.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => vars[k] ?? '');
// Wording staff can change through an approval. Returns null if the template is not approved.
export const fromTemplate = async (conn, code, vars = {}) => {
  const t = await conn('message_templates').where({ code, status: 'approved' }).first();
  return t && { subject: render(t.subject, vars), body: render(t.body, vars), category: t.category };
};

// ---- Delivery ----

// Each message has its own transaction, so a crash can repeat at most the one being sent.
const sendOne = (ready) => db.transaction(async (trx) => {
  const n = await trx('notifications').where({ status: 'queued' }).whereIn('channel', ready).where('next_attempt_at', '<=', trx.fn.now())
    .orderByRaw("(category IN ('security','emergency')) DESC, created_at").forUpdate().skipLocked().first();
  if (!n) return false;
  const save = (patch) => trx('notifications').where({ id: n.id }).update(patch);
  const reason = await blockedBy(trx, { userId: n.user_id, address: n.recipient, category: n.category });
  if (reason) { await save({ status: 'suppressed', last_error: reason }); return true; }
  try {
    const reference = await providers[n.channel].send(n);
    // One-time codes are not kept once delivered. Other messages are the record of what the College said.
    await save({ status: 'sent', sent_at: trx.fn.now(), provider_reference: reference ?? null, last_error: null, ...(n.category === 'security' ? { body: '[sent]' } : {}) });
  } catch (err) {
    logger.error(`Notification ${n.id} failed: ${err.message}`);
    const attempts = n.attempts + 1;
    await save({ attempts, last_error: err.message.slice(0, 500), status: attempts >= MAX_ATTEMPTS ? 'failed' : 'queued', next_attempt_at: new Date(Date.now() + 2 ** attempts * 60_000) });
  }
  return true;
});

export const sendQueued = async (limit = 20) => {
  const ready = Object.keys(providers).filter((c) => providers[c].isReady());
  let sent = 0;
  while (ready.length && sent < limit && await sendOne(ready)) sent += 1;
  return sent;
};
