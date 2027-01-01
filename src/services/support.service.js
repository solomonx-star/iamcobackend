import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { paginate, pick } from '../utils/rows.js';
import { can, has, loadGrants, scopeQuery } from './access.service.js';
import { audit } from './audit.service.js';
import { saveFile, sendFile } from './file.service.js';
import { notify, notifyAddress } from './notification.service.js';
import { nextNumber } from './settings.service.js';

const SCOPE = { campusId: 't.campus_id', programmeId: 't.programme_id', departmentId: 'pr.department_id' };
const query = (conn = db) => conn('support_tickets as t').join('support_categories as c', 'c.code', 't.category').leftJoin('programmes as pr', 'pr.id', 't.programme_id')
  .leftJoin('users as ru', 'ru.id', 't.requester_id').leftJoin('persons as rp', 'rp.id', 'ru.person_id').leftJoin('users as ou', 'ou.id', 't.owner_id').leftJoin('persons as op', 'op.id', 'ou.person_id')
  .select('t.*', 'c.name as category_name', 'c.permission', 'c.confidential', 'pr.department_id', conn.raw("coalesce(rp.first_name || ' ' || rp.last_name, t.contact_name) as requester_name"),
    conn.raw("op.first_name || ' ' || op.last_name as owner_name"), conn.raw("(t.status NOT IN ('resolved','closed') AND t.due_at < now()) as overdue"));
const scopeOf = (t) => ({ campusId: t.campus_id, programmeId: t.programme_id, departmentId: t.department_id });

// Overseeing the helpdesk does not open confidential cases. Those need the right for that kind of case, ownership, or being let in.
const isHandler = async (conn, actor, t) => t.requester_id !== actor.id && (t.owner_id === actor.id || can(actor, t.permission, scopeOf(t))
  || (!t.confidential && can(actor, 'helpdesk.manage', scopeOf(t))) || Boolean(await conn('ticket_access').where({ ticket_id: t.id, user_id: actor.id }).first()));

const load = async (conn, actor, id) => {
  const t = await query(conn).where('t.id', id).first();
  const handler = t && await isHandler(conn, actor, t);
  if (!t || !(handler || t.requester_id === actor.id)) throw new HttpError(404, 'Request not found');
  return { t, handler };
};
const lock = async (trx, actor, id) => {
  await trx('support_tickets').where({ id }).forUpdate().first('id');
  const r = await load(trx, actor, id);
  if (!r.handler) throw new HttpError(403, 'Access denied');
  return r.t;
};

// Emails about confidential cases say only that something changed.
const tell = (trx, t, userId, subject, text) => notify(trx, userId, 'ticket_update', `${t.reference}: ${t.confidential ? 'update on your case' : subject}`,
  t.confidential ? 'There is an update. Sign in to read it.' : text, { category: 'service' });
const note = (trx, t, actor, body) => trx('ticket_messages').insert({ ticket_id: t.id, author_id: actor.id, body, internal: true });

const open = async (trx, actor, body, requester) => {
  const c = await trx('support_categories').where({ code: body.category }).first();
  if (!c) throw new HttpError(400, 'Choose a category from the list');
  const [t] = await trx('support_tickets').insert({
    ...pick(body, ['category', 'subject', 'campusId', 'programmeId']), ...requester, reference: await nextNumber(trx, 'ticket_reference', new Date().getFullYear()),
    due_at: new Date(Date.now() + c.due_days * 86_400_000),
  }).returning('*');
  await trx('ticket_messages').insert({ ticket_id: t.id, author_id: requester.requester_id ?? null, body: body.message });
  await audit(trx, actor, 'ticket.opened', 'support_ticket', t.id, { after: { category: t.category } });
  return { ...t, confidential: c.confidential };
};
export const createTicket = (actor, body) => db.transaction(async (trx) => {
  const t = await open(trx, actor, body, { requester_id: actor.id });
  await tell(trx, t, actor.id, 'request received', `We have received your request "${t.subject}".`);
  return t.id;
});
// From the public website. The name and contact are optional, because some people will only report anonymously.
export const publicComplaint = (body, visitor) => db.transaction(async (trx) => {
  const t = await open(trx, visitor, { ...body, category: 'complaint' }, { contact_name: body.name || null, contact_email: body.email || null, contact_phone: body.phone || null });
  if (body.email) await notifyAddress(trx, body.email, 'complaint_received', `${t.reference}: we have received your message`, 'Thank you. Your message has been passed to the person who handles complaints. Keep the reference above.');
  return t.reference;
});

export const myTickets = (actor) => query().where('t.requester_id', actor.id).orderBy('t.created_at', 'desc').limit(200);
export const queue = async (actor, f) => {
  const categories = await db('support_categories').select('code', 'permission', 'confidential');
  const q = query().where((w) => w.whereNull('t.requester_id').orWhereNot('t.requester_id', actor.id)).where((w) => {
    w.where('t.owner_id', actor.id).orWhereIn('t.id', db('ticket_access').where({ user_id: actor.id }).select('ticket_id'));
    for (const c of categories) if (has(actor, c.permission)) w.orWhere((x) => scopeQuery(x.where('t.category', c.code), actor, c.permission, SCOPE));
    if (has(actor, 'helpdesk.manage')) w.orWhere((x) => scopeQuery(x.where('c.confidential', false), actor, 'helpdesk.manage', SCOPE));
  });
  if (f.status) q.where('t.status', f.status); else q.whereNotIn('t.status', ['resolved', 'closed']);
  if (f.category) q.where('t.category', f.category);
  if (f.priority) q.where('t.priority', f.priority);
  if (f.owner === 'me') q.where('t.owner_id', actor.id);
  if (f.owner === 'nobody') q.whereNull('t.owner_id');
  if (f.overdue === 'true') q.where('t.due_at', '<', db.fn.now());
  return paginate(q, f, [{ column: db.raw("array_position(ARRAY['urgent','high','normal','low'], t.priority)") }, 't.due_at', 't.id']);
};

export const getTicket = async (actor, id) => {
  const { t, handler } = await load(db, actor, id);
  const messages = await db('ticket_messages as m').leftJoin('files as f', 'f.id', 'm.file_id').leftJoin('users as u', 'u.id', 'm.author_id').leftJoin('persons as p', 'p.id', 'u.person_id')
    .where('m.ticket_id', id).modify((q) => { if (!handler) q.where('m.internal', false); }).orderBy('m.created_at')
    .select('m.id', 'm.body', 'm.internal', 'm.created_at', 'f.file_name', db.raw("p.first_name || ' ' || p.last_name as author"), db.raw('m.author_id IS NOT DISTINCT FROM ? AS from_requester', [t.requester_id]));
  if (handler && t.confidential) await audit(db, actor, 'case.opened', 'support_ticket', id);
  const { permission, department_id: _, ...view } = t;
  if (!handler) { delete view.escalated_by; return { ...view, messages }; }
  const access = await db('ticket_access as a').join('users as u', 'u.id', 'a.user_id').join('persons as p', 'p.id', 'u.person_id').where('a.ticket_id', id).select('a.user_id as id', db.raw("p.first_name || ' ' || p.last_name as name"));
  return { ...view, messages, access, can_handle: true };
};

export const reply = (actor, id, { message, internal }, file) => db.transaction(async (trx) => {
  await trx('support_tickets').where({ id }).forUpdate().first('id');
  const { t, handler } = await load(trx, actor, id);
  if (t.status === 'closed') throw new HttpError(409, 'This request is closed. Open a new one');
  const saved = file && await saveFile(trx, file, actor.id, { office: true });
  const hidden = handler && (internal === true || internal === 'true');
  await trx('ticket_messages').insert({ ticket_id: id, author_id: actor.id, body: message, internal: hidden, file_id: saved?.id ?? null });
  await audit(trx, actor, 'ticket.replied', 'support_ticket', id, { after: { internal: hidden } });
  if (hidden) return;
  if (handler) {
    await trx('support_tickets').where({ id }).update({ status: 'waiting', owner_id: t.owner_id ?? actor.id });
    if (t.requester_id) await tell(trx, t, t.requester_id, 'new reply', message);
    else if (t.contact_email) await notifyAddress(trx, t.contact_email, 'ticket_reply', `${t.reference}: reply from the College`, message);
  } else {
    // Writing again reopens something marked as resolved.
    await trx('support_tickets').where({ id }).update({ status: t.owner_id ? 'in_progress' : 'open', resolved_at: null });
    if (t.owner_id) await tell(trx, t, t.owner_id, 'the requester has replied', `There is a new message on "${t.subject}".`);
  }
});
export const attachment = async (actor, id, messageId, res) => {
  const { handler } = await load(db, actor, id);
  const m = await db('ticket_messages').where({ id: messageId, ticket_id: id }).modify((q) => { if (!handler) q.where({ internal: false }); }).first('file_id');
  if (!m?.file_id) throw new HttpError(404, 'File not found');
  await sendFile(db, res, m.file_id);
};

const staffMember = async (trx, userId) => {
  const u = await trx('users').where({ id: userId, status: 'active' }).whereIn('portal_role', ['admin', 'lecturer', 'super_admin']).first('id');
  if (!u) throw new HttpError(400, 'Choose an active member of staff');
};
export const assign = (actor, id, userId) => db.transaction(async (trx) => {
  const t = await lock(trx, actor, id);
  if (userId) {
    await staffMember(trx, userId);
    if (userId === t.requester_id) throw new HttpError(409, 'The person who asked cannot handle their own request');
    // A case may go to somebody outside the team, but only on purpose: they must be let in first.
    const allowed = (await loadGrants(userId, trx)).some((g) => g.permissions.includes(t.permission)) || await trx('ticket_access').where({ ticket_id: id, user_id: userId }).first();
    if (t.confidential && !allowed) throw new HttpError(409, 'Give this person access to the case first');
  }
  await trx('support_tickets').where({ id }).update({ owner_id: userId ?? null, status: t.status === 'open' && userId ? 'in_progress' : t.status });
  await audit(trx, actor, 'ticket.assigned', 'support_ticket', id, { before: { owner: t.owner_id }, after: { owner: userId ?? null } });
  if (userId && userId !== actor.id) await tell(trx, t, userId, 'assigned to you', `"${t.subject}" is now yours to handle.`);
});

export const setAccess = (actor, id, userIds) => db.transaction(async (trx) => {
  const t = await lock(trx, actor, id);
  if (t.owner_id !== actor.id && !can(actor, t.permission, scopeOf(t))) throw new HttpError(403, 'Only the person handling this can let others in');
  for (const u of userIds) {
    await staffMember(trx, u);
    if (u === t.requester_id) throw new HttpError(409, 'The person who asked cannot be given staff access');
  }
  const before = await trx('ticket_access').where({ ticket_id: id }).pluck('user_id');
  await trx('ticket_access').where({ ticket_id: id }).whereNotIn('user_id', userIds).del();
  for (const u of userIds.filter((x) => !before.includes(x))) {
    await trx('ticket_access').insert({ ticket_id: id, user_id: u, granted_by: actor.id });
    await tell(trx, t, u, 'you have been added', `You can now see "${t.subject}".`);
  }
  await audit(trx, actor, 'ticket.access_changed', 'support_ticket', id, { before: { userIds: before }, after: { userIds } });
});

export const update = (actor, id, body) => db.transaction(async (trx) => {
  const t = await lock(trx, actor, id);
  const patch = pick(body, ['priority', 'dueAt', 'category', 'campusId', 'programmeId']);
  if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to update');
  if (patch.category && !(await trx('support_categories').where({ code: patch.category }).first())) throw new HttpError(400, 'Choose a category from the list');
  if (patch.due_at) patch.overdue_notified_at = null;
  await trx('support_tickets').where({ id }).update(patch);
  await audit(trx, actor, 'ticket.updated', 'support_ticket', id, { before: Object.fromEntries(Object.keys(patch).map((k) => [k, t[k]])), after: patch });
});

const handlersOf = async (trx, permission) => trx('user_roles as ur').join('role_permissions as rp', 'rp.role_code', 'ur.role_code').join('users as u', 'u.id', 'ur.user_id')
  .where({ 'rp.permission_code': permission, 'u.status': 'active' }).whereNull('ur.revoked_at').whereNull('ur.campus_id').whereNull('ur.department_id').whereNull('ur.programme_id').whereNull('ur.cohort_id')
  .where((q) => q.whereNull('ur.expires_at').orWhere('ur.expires_at', '>', trx.fn.now())).distinct('u.id').pluck('u.id');
export const escalate = (actor, id, reason) => db.transaction(async (trx) => {
  const t = await lock(trx, actor, id);
  await trx('support_tickets').where({ id }).update({ priority: 'urgent', escalated_at: trx.fn.now(), escalated_by: actor.id });
  await note(trx, t, actor, `Escalated: ${reason}`);
  await audit(trx, actor, 'ticket.escalated', 'support_ticket', id);
  const people = await handlersOf(trx, t.confidential ? t.permission : 'helpdesk.manage');
  for (const u of people) if (u !== actor.id && u !== t.requester_id) await tell(trx, t, u, 'escalated', `"${t.subject}" has been escalated.`);
});

export const resolve = (actor, id, resolution) => db.transaction(async (trx) => {
  const t = await lock(trx, actor, id);
  if (['resolved', 'closed'].includes(t.status)) throw new HttpError(409, `This request is already ${t.status}`);
  await trx('support_tickets').where({ id }).update({ status: 'resolved', resolution, resolved_at: trx.fn.now(), owner_id: t.owner_id ?? actor.id });
  await audit(trx, actor, 'ticket.resolved', 'support_ticket', id);
  if (t.requester_id) await tell(trx, t, t.requester_id, 'resolved', `${resolution}\n\nReply if this does not settle it.`);
  else if (t.contact_email) await notifyAddress(trx, t.contact_email, 'ticket_reply', `${t.reference}: outcome`, resolution);
});
export const close = (actor, id) => db.transaction(async (trx) => {
  await trx('support_tickets').where({ id }).forUpdate().first('id');
  const { t } = await load(trx, actor, id);
  if (t.requester_id !== actor.id && t.status !== 'resolved') throw new HttpError(409, 'Record how this was resolved first');
  await trx('support_tickets').where({ id }).update({ status: 'closed' });
  await audit(trx, actor, 'ticket.closed', 'support_ticket', id);
});

export const remindOverdue = () => db.transaction(async (trx) => {
  const due = await trx('support_tickets').whereNotIn('status', ['resolved', 'closed']).where('due_at', '<', trx.fn.now()).whereNull('overdue_notified_at').limit(200).forUpdate().skipLocked();
  const categories = new Map((await trx('support_categories')).map((c) => [c.code, c]));
  for (const row of due) {
    const c = categories.get(row.category);
    const t = { ...row, confidential: c.confidential };
    const people = t.owner_id ? [t.owner_id] : await handlersOf(trx, c.permission);
    for (const u of people) if (u !== t.requester_id) await tell(trx, t, u, 'overdue', `"${t.subject}" has passed its due date.`);
    await trx('support_tickets').where({ id: t.id }).update({ overdue_notified_at: trx.fn.now() });
  }
  return due.length;
});
