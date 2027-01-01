// Templates, group messages, preferences and consent. Delivery itself is in notification.service.js.
import { endAll } from '../sponsors/service.js';
import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { paginate, pick } from '../utils/rows.js';
import { assertCan, can } from './access.service.js';
import { registerApproval, requestApproval } from './approval.service.js';
import { audit } from './audit.service.js';
import * as n from './notification.service.js';

const found = (row, name) => { if (!row) throw new HttpError(404, `${name} not found`); return row; };

// ---- Templates ----

export const TEMPLATE_VARIABLES = ['firstName', 'programme', 'campus', 'officerName', 'collegeName'];
const checkPlaceholders = (allowed, ...texts) => {
  const unknown = texts.flatMap(n.placeholders).find((p) => !allowed.includes(p));
  if (unknown) throw new HttpError(400, `{{${unknown}}} cannot be used here. Use: ${allowed.map((v) => `{{${v}}}`).join(', ')}`);
};

export const createTemplate = (actor, body) => db.transaction(async (trx) => {
  checkPlaceholders(TEMPLATE_VARIABLES, body.subject, body.body);
  if (['security', 'emergency'].includes(body.category)) throw new HttpError(400, 'Templates cannot use this category');
  const [t] = await trx('message_templates').insert({ ...pick(body, ['code', 'name', 'category', 'subject', 'body']), variables: TEMPLATE_VARIABLES, created_by: actor.id }).returning('*');
  await audit(trx, actor, 'message_template.created', 'message_template', t.id, { after: t });
  await requestApproval(trx, actor, {
    kind: 'message_template.change', entityType: 'message_template', entityId: t.id, reason: body.reason ?? 'New template',
    payload: pick(body, ['name', 'subject', 'body']),
  });
  return t;
});

export const changeTemplate = (actor, id, body) => db.transaction(async (trx) => {
  const t = found(await trx('message_templates').where({ id }).first(), 'Template');
  const payload = pick(body, ['name', 'subject', 'body', 'status']);
  if (payload.status === 'retired' && t.is_system) throw new HttpError(409, 'The system needs this template, so it cannot be retired');
  checkPlaceholders(t.variables, payload.subject ?? '', payload.body ?? '');
  return requestApproval(trx, actor, { kind: 'message_template.change', entityType: 'message_template', entityId: id, reason: body.reason, payload });
});
registerApproval('message_template.change', {
  permission: 'approve.message',
  apply: async (trx, r) => { await trx('message_templates').where({ id: r.entity_id }).update({ status: 'approved', ...r.payload }); },
});

// ---- Audiences ----

const scopeOf = async (trx, a) => {
  let { campusId, programmeId } = a;
  const intake = a.cohortId ? found(await trx('cohorts as c').join('intakes as i', 'i.id', 'c.intake_id').where('c.id', a.cohortId).first('i.*'), 'Cohort')
    : a.intakeId && found(await trx('intakes').where({ id: a.intakeId }).first(), 'Intake');
  if (intake) { campusId = intake.campus_id; programmeId = intake.programme_id; }
  const p = programmeId && found(await trx('programmes').where({ id: programmeId }).first('department_id'), 'Programme');
  return { campusId, programmeId, departmentId: p ? p.department_id : undefined, cohortId: a.cohortId };
};

const narrow = (q, a, cols) => {
  for (const [key, col] of Object.entries(cols)) if (a[key]) q.where(col, a[key]);
  const unusable = ['campusId', 'programmeId', 'intakeId', 'cohortId', 'role', 'stage'].find((k) => a[k] && !cols[k]);
  if (unusable) throw new HttpError(400, `${unusable} does not apply to ${a.type}`);
  return q;
};
const NAME = ['p.first_name'];
const AUDIENCES = {
  students: (c, a) => narrow(c('enrolments as e').join('students as s', 's.id', 'e.student_id').join('persons as p', 'p.id', 's.person_id')
    .leftJoin('users as u', 'u.person_id', 'p.id').where('e.status', 'active'), a,
  { campusId: 'e.campus_id', programmeId: 'e.programme_id', intakeId: 'e.intake_id', cohortId: 'e.cohort_id' }),
  applicants: (c, a) => narrow(c('applications as ap').join('intakes as i', 'i.id', 'ap.intake_id').join('persons as p', 'p.id', 'ap.person_id')
    .leftJoin('users as u', 'u.person_id', 'p.id').whereNotIn('ap.status', ['rejected', 'withdrawn', 'offer_declined', 'offer_expired', 'registered']), a,
  { campusId: 'i.campus_id', programmeId: 'i.programme_id', intakeId: 'ap.intake_id', stage: 'ap.status' }),
  // Only people who finished and who agreed to hear from the College.
  alumni: (c, a) => narrow(c('enrolments as e').join('students as s', 's.id', 'e.student_id').join('persons as p', 'p.id', 's.person_id').leftJoin('users as u', 'u.person_id', 'p.id')
    .whereIn('e.status', ['completed', 'graduated', 'alumni']).whereRaw("(SELECT k.granted FROM consent_records k WHERE k.person_id = p.id AND k.purpose = 'alumni_contact' ORDER BY k.id DESC LIMIT 1)"), a,
  { campusId: 'e.campus_id', programmeId: 'e.programme_id', intakeId: 'e.intake_id', cohortId: 'e.cohort_id' }),
  staff: (c, a) => {
    const q = c('users as u').join('persons as p', 'p.id', 'u.person_id').whereIn('u.portal_role', ['admin', 'lecturer', 'super_admin']);
    if (a.role || a.campusId) q.join('user_roles as ur', 'ur.user_id', 'u.id').whereNull('ur.revoked_at').where((w) => w.whereNull('ur.expires_at').orWhere('ur.expires_at', '>', c.fn.now()));
    return narrow(q, a, { campusId: 'ur.campus_id', role: 'ur.role_code' });
  },
  everyone: (c, a) => narrow(c('users as u').join('persons as p', 'p.id', 'u.person_id'), a, {}),
  leads: (c, a) => narrow(c('leads as p').whereNull('p.merged_into').whereNull('p.erased_at'), a, { campusId: 'p.campus_id', programmeId: 'p.programme_id', intakeId: 'p.intake_id', stage: 'p.stage' }),
};

const recipients = async (conn, { audience, channel }) => {
  const isLead = audience.type === 'leads';
  const phone = ['sms', 'whatsapp'].includes(channel);
  const q = AUDIENCES[audience.type](conn, audience).select(NAME);
  if (isLead) q.select(conn.raw('NULL::uuid as user_id'), phone ? 'p.phone as address' : 'p.email as address');
  else {
    q.where((w) => w.whereNull('u.id').orWhere('u.status', 'active'));
    q.select('u.id as user_id', phone ? 'p.phone as address' : conn.raw('coalesce(u.email, p.email) as address'));
  }
  const byAddress = new Map();
  for (const r of await q) if (r.address && (channel !== 'in_app' || r.user_id)) byAddress.set(r.address.toLowerCase(), { userId: r.user_id, address: r.address, firstName: r.first_name });
  return [...byAddress.values()];
};

// ---- Broadcasts ----

const checkBroadcast = async (trx, actor, permission, b) => {
  checkPlaceholders(['firstName'], b.subject, b.body);
  if (b.audience.type === 'leads' && b.category !== 'marketing') throw new HttpError(400, 'Messages to enquirers must use the marketing category, which respects consent');
  if (b.audience.type === 'leads' && b.channel === 'in_app') throw new HttpError(400, 'Enquirers have no inbox');
  if (!AUDIENCES[b.audience.type]) throw new HttpError(400, 'Unknown audience');
  assertCan(actor, permission, await scopeOf(trx, b.audience));
};
const KEYS = ['title', 'category', 'channel', 'subject', 'body', 'audience', 'scheduledAt'];
const row = (body) => { const r = pick(body, KEYS); if (r.audience) r.audience = JSON.stringify(r.audience); return r; };

export const createBroadcast = (actor, body) => db.transaction(async (trx) => {
  await checkBroadcast(trx, actor, 'messages.send', { channel: 'email', ...body });
  const [b] = await trx('broadcasts').insert({ ...row(body), created_by: actor.id }).returning('*');
  await audit(trx, actor, 'broadcast.created', 'broadcast', b.id, { after: b });
  return b;
});

const lockBroadcast = async (trx, actor, id) => {
  const b = found(await trx('broadcasts').where({ id }).forUpdate().first(), 'Message');
  assertCan(actor, 'messages.send', await scopeOf(trx, b.audience));
  return b;
};
export const updateBroadcast = (actor, id, body) => db.transaction(async (trx) => {
  const before = await lockBroadcast(trx, actor, id);
  if (before.status !== 'draft') throw new HttpError(409, 'Only a draft can be changed');
  await checkBroadcast(trx, actor, 'messages.send', { ...before, ...pick(body, KEYS) });
  const [after] = await trx('broadcasts').where({ id }).update(row(body)).returning('*');
  await audit(trx, actor, 'broadcast.updated', 'broadcast', id, { before, after });
  return after;
});

export const submitBroadcast = (actor, id, reason) => db.transaction(async (trx) => {
  const b = await lockBroadcast(trx, actor, id);
  if (b.status !== 'draft') throw new HttpError(409, `This message is already ${b.status}`);
  if (!n.channelReady(b.channel)) throw new HttpError(409, `No ${b.channel} provider is connected`);
  const people = await recipients(trx, b);
  if (!people.length) throw new HttpError(409, 'Nobody matches this audience');
  await trx('broadcasts').where({ id }).update({ status: 'pending' });
  const scope = await scopeOf(trx, b.audience);
  return requestApproval(trx, actor, {
    kind: 'broadcast.send', entityType: 'broadcast', entityId: id, reason, scope,
    payload: { title: b.title, category: b.category, channel: b.channel, subject: b.subject, body: b.body, audience: b.audience, recipients: people.length, scheduledAt: b.scheduled_at },
  });
});
registerApproval('broadcast.send', {
  permission: 'approve.message',
  apply: (trx, r, actor) => trx('broadcasts').where({ id: r.entity_id }).update({ status: 'approved', approved_by: actor.id }),
  reject: (trx, r) => trx('broadcasts').where({ id: r.entity_id }).update({ status: 'draft' }),
});

export const cancelBroadcast = (actor, id) => db.transaction(async (trx) => {
  const b = await lockBroadcast(trx, actor, id);
  if (!['draft', 'approved'].includes(b.status)) throw new HttpError(409, b.status === 'pending' ? 'Cancel the approval request first' : `This message is already ${b.status}`);
  await trx('broadcasts').where({ id }).update({ status: 'cancelled' });
  await audit(trx, actor, 'broadcast.cancelled', 'broadcast', id);
});

const release = async (trx, b) => {
  const people = await recipients(trx, b);
  await n.queueBroadcast(trx, b, people);
  await trx('broadcasts').where({ id: b.id }).update({ status: 'sent', sent_at: trx.fn.now() });
  return people.length;
};
// Queues approved messages whose time has come. Recipients are worked out now, not when it was written.
export const releaseBroadcasts = async () => {
  let count = 0;
  const next = () => db.transaction(async (trx) => {
    const b = await trx('broadcasts').where({ status: 'approved' }).where((q) => q.whereNull('scheduled_at').orWhere('scheduled_at', '<=', trx.fn.now()))
      .orderBy('created_at').forUpdate().skipLocked().first();
    if (b) await release(trx, b);
    return Boolean(b);
  });
  while (await next()) count += 1;
  return count;
};

// Goes out at once, without a second person, because minutes matter. It is audited.
export const sendEmergency = (actor, body) => db.transaction(async (trx) => {
  const draft = { ...body, category: 'emergency', channel: body.channel ?? 'email', title: body.title ?? body.subject };
  await checkBroadcast(trx, actor, 'messages.emergency', draft);
  if (!n.channelReady(draft.channel) && draft.channel !== 'email') throw new HttpError(409, `No ${draft.channel} provider is connected`);
  const [b] = await trx('broadcasts').insert({ ...row({ ...draft, scheduledAt: undefined }), created_by: actor.id }).returning('*');
  const count = await release(trx, b);
  await audit(trx, actor, 'broadcast.emergency_sent', 'broadcast', b.id, { after: { ...draft, recipients: count } });
  return { ...b, status: 'sent', recipients: count };
});

export const previewAudience = async (actor, body) => {
  if (!AUDIENCES[body.audience.type]) throw new HttpError(400, 'Unknown audience');
  assertCan(actor, 'messages.send', await scopeOf(db, body.audience));
  return { recipients: (await recipients(db, { channel: 'email', ...body })).length };
};

export const listBroadcasts = async (actor, f) => {
  const rows = await db('broadcasts as b').modify((q) => { if (f.status) q.where('b.status', f.status); }).orderBy('b.created_at', 'desc').limit(200)
    .select('b.*', db.raw(`(SELECT coalesce(jsonb_object_agg(s, c), '{}') FROM (SELECT status s, count(*) c FROM notifications WHERE broadcast_id = b.id GROUP BY status) x) AS delivery`));
  const visible = await Promise.all(rows.map(async (b) => can(actor, 'messages.read') || can(actor, 'messages.send', await scopeOf(db, b.audience))));
  return rows.filter((_, i) => visible[i]);
};

// ---- Inbox, delivery log, preferences ----

export const inbox = (actor, f) => {
  const q = db('notifications').where({ user_id: actor.id }).whereNot('category', 'security').whereIn('channel', ['email', 'in_app'])
    .select('id', 'category', 'template', 'subject', 'body', 'created_at', 'read_at');
  if (f.unread === 'true') q.whereNull('read_at');
  return paginate(q, f, [{ column: 'created_at', order: 'desc' }, 'id']);
};
export const unreadCount = async (actor) => (await db('notifications').where({ user_id: actor.id }).whereNot('category', 'security')
  .whereIn('channel', ['email', 'in_app']).whereNull('read_at').count({ n: '*' }).first()).n;
export const markRead = (actor, id) => db('notifications').where({ user_id: actor.id }).whereNull('read_at')
  .modify((q) => { if (id) q.where({ id }); }).update({ read_at: db.fn.now() });

// Message text is left out: it can hold personal matters that the person reading the log has no right to.
export const deliveryLog = (f) => {
  const q = db('notifications').select('id', 'user_id', 'recipient', 'channel', 'category', 'template', 'status', 'attempts', 'last_error', 'provider_reference', 'broadcast_id',
    'created_at', 'next_attempt_at', 'sent_at');
  for (const [k, col] of [['status', 'status'], ['channel', 'channel'], ['category', 'category'], ['recipient', 'recipient'], ['broadcastId', 'broadcast_id']]) if (f[k]) q.where(col, f[k]);
  return paginate(q, f, [{ column: 'created_at', order: 'desc' }, 'id']);
};
export const retry = (actor, id) => db.transaction(async (trx) => {
  const done = await trx('notifications').where({ id, status: 'failed' }).update({ status: 'queued', attempts: 0, next_attempt_at: trx.fn.now() });
  if (!done) throw new HttpError(409, 'Only a failed message can be sent again');
  await audit(trx, actor, 'notification.retried', 'notification', id);
});

export const preferences = async (actor) => {
  const rows = await db('message_categories as c').leftJoin('notification_preferences as p', (j) => j.on('p.category', 'c.code').andOnVal('p.user_id', actor.id))
    .orderBy('c.name').select('c.code', 'c.name', 'c.can_opt_out', 'c.needs_consent', 'p.email');
  const marketing = await n.hasMarketingConsent(db, actor.email);
  return rows.map((r) => ({ category: r.code, name: r.name, canChange: r.can_opt_out, email: r.needs_consent ? marketing : r.email ?? true }));
};
export const setPreference = (actor, { category, email }) => db.transaction(async (trx) => {
  const c = found(await trx('message_categories').where({ code: category }).first(), 'Category');
  if (!c.can_opt_out) throw new HttpError(409, 'These messages are part of your record with the College and cannot be turned off');
  if (c.needs_consent) {
    if (email && !actor.emailVerified) throw new HttpError(403, 'Verify your email address first');
    await n.recordMarketingConsent(trx, actor.email, email, 'account settings', actor.id);
  } else await trx('notification_preferences').insert({ user_id: actor.id, category, email }).onConflict(['user_id', 'category']).merge();
  await audit(trx, actor, 'notification.preference_changed', 'user', actor.id, { after: { category, email } });
});

// ---- Consent other than marketing ----

const PURPOSES = ['sponsor_access', 'photo_testimonial', 'alumni_contact'];
export const hasConsent = async (conn, personId, purpose) =>
  Boolean((await conn('consent_records').where({ person_id: personId, purpose }).orderBy('id', 'desc').first('granted'))?.granted);
export const consents = async (actor) => {
  const rows = await db('consent_records').where({ person_id: actor.personId }).distinctOn('purpose').orderBy([{ column: 'purpose' }, { column: 'id', order: 'desc' }]);
  return PURPOSES.map((purpose) => {
    const r = rows.find((x) => x.purpose === purpose);
    return { purpose, granted: r?.granted ?? false, details: r?.details ?? {}, recordedAt: r?.recorded_at ?? null };
  });
};
export const setConsent = (actor, { purpose, granted, details }) => db.transaction(async (trx) => {
  await trx('consent_records').insert({ purpose, person_id: actor.personId, granted, source: 'account settings', details: JSON.stringify(details ?? {}), recorded_by: actor.id });
  if (purpose === 'sponsor_access' && !granted) await endAll(trx, actor);
  await audit(trx, actor, granted ? 'consent.given' : 'consent.withdrawn', 'person', actor.personId, { after: { purpose, details } });
});
