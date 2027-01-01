import nodemailer from 'nodemailer';
import db from '../config/db.js';
import logger from '../utils/logger.js';

// Queued with the change that caused it. sendQueued() delivers after that change is saved.
export const notify = async (trx, userId, template, subject, body) => {
  const user = await trx('users').where({ id: userId }).first('id', 'email');
  if (!user) return;
  await trx('notifications').insert({ user_id: user.id, recipient: user.email, template, subject, body });
};

export const notifyPerson = async (trx, personId, ...rest) => {
  const user = await trx('users').where({ person_id: personId }).first('id');
  if (user) await notify(trx, user.id, ...rest);
};

let transport;
const getTransport = () => {
  if (!process.env.SMTP_HOST) return null;
  transport ??= nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === 'true',
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD } : undefined,
  });
  return transport;
};

export const sendQueued = async (limit = 20) => {
  const mailer = getTransport();
  if (!mailer) return 0;
  return db.transaction(async (trx) => {
    const rows = await trx('notifications').where({ status: 'queued', channel: 'email' })
      .orderBy('created_at').limit(limit).forUpdate().skipLocked();
    for (const n of rows) {
      try {
        await mailer.sendMail({ from: process.env.SMTP_FROM, to: n.recipient, subject: n.subject, text: n.body });
        // Bodies can hold one-time codes, so they are not kept once delivered.
        await trx('notifications').where({ id: n.id }).update({ status: 'sent', sent_at: trx.fn.now(), body: '[sent]' });
      } catch (err) {
        logger.error(`Notification ${n.id} failed: ${err.message}`);
        await trx('notifications').where({ id: n.id })
          .update({ attempts: n.attempts + 1, last_error: err.message, status: n.attempts >= 4 ? 'failed' : 'queued' });
      }
    }
    return rows.length;
  });
};
