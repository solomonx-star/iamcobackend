import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { like, paginate, pick, toCsv } from '../utils/rows.js';
import { assertCan, can, has, loadGrants, scopeQuery } from './access.service.js';
import { audit } from './audit.service.js';
import * as n from './notification.service.js';

const found = (row, name) => { if (!row) throw new HttpError(404, `${name} not found`); return row; };
export const MANUAL_STAGES = ['new', 'contacted', 'counselling', 'not_proceeding'];
const SCOPE = { campusId: 'l.campus_id', programmeId: 'l.programme_id', departmentId: 'pr.department_id' };

// 079 424282, 0023279424282 and +232 79 424282 are the same Sierra Leone number.
export const normalPhone = (v) => {
  if (!v) return null;
  let d = String(v).replace(/[^\d+]/g, '');
  if (d.startsWith('00')) d = `+${d.slice(2)}`;
  else if (/^0\d{8}$/.test(d)) d = `+232${d.slice(1)}`;
  else if (!d.startsWith('+')) d = d.length === 8 ? `+232${d}` : `+${d}`;
  if (!/^\+\d{8,15}$/.test(d)) throw new HttpError(400, 'Enter a valid phone number');
  return d;
};

const query = (conn = db) => conn('leads as l').leftJoin('programmes as pr', 'pr.id', 'l.programme_id').leftJoin('campuses as c', 'c.id', 'l.campus_id').leftJoin('campaigns as cm', 'cm.id', 'l.campaign_id')
  .leftJoin('users as u', 'u.id', 'l.assigned_to').leftJoin('persons as p', 'p.id', 'u.person_id').whereNull('l.merged_into')
  .select('l.*', 'pr.name as programme_name', 'pr.department_id', 'c.name as campus_name', 'cm.name as campaign_name', conn.raw("p.first_name || ' ' || p.last_name as assigned_name"));
const scopeOf = (l) => ({ campusId: l.campus_id, programmeId: l.programme_id, departmentId: l.department_id });
const scopeFor = async (conn, r) => ({ campusId: r.campus_id, programmeId: r.programme_id,
  departmentId: r.programme_id ? (await conn('programmes').where({ id: r.programme_id }).first('department_id'))?.department_id : undefined });

// The assigned officer can always work on their own enquiries.
const mayUse = (actor, l, permission) => can(actor, permission, scopeOf(l)) || (l.assigned_to === actor.id && has(actor, permission));
const open = async (conn, actor, id, permission) => {
  const l = await query(conn).where('l.id', id).first();
  if (!l || !mayUse(actor, l, 'leads.read')) throw new HttpError(404, 'Enquiry not found');
  if (!mayUse(actor, l, permission)) throw new HttpError(403, 'Access denied');
  if (permission !== 'leads.read' && l.erased_at) throw new HttpError(409, 'This enquiry was erased at the person’s request');
  return l;
};
const lock = async (trx, actor, id, permission = 'leads.manage') => { await trx('leads').where({ id }).forUpdate().first('id'); return open(trx, actor, id, permission); };
const log = (trx, leadId, type, rest = {}, actor = null) => trx('lead_activities').insert({ lead_id: leadId, type, created_by: actor?.id ?? null, ...rest });

// One record per prospect. Families share phones and mailboxes, so the name must match too.
const findSame = async (trx, r) => {
  const rows = await trx('leads').whereNull('merged_into').whereNull('erased_at').where((q) => {
    q.whereRaw('false');
    if (r.email) q.orWhere('email', r.email);
    if (r.phone) q.orWhere('phone', r.phone);
  }).orderBy('created_at');
  const same = (x) => x.first_name.toLowerCase() === r.first_name.toLowerCase() && x.last_name.toLowerCase() === r.last_name.toLowerCase();
  return { same: rows.find(same), similar: rows[0] };
};
const lockContacts = async (trx, r) => {
  for (const k of [r.email?.toLowerCase(), r.phone].filter(Boolean).sort()) await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [`lead:${k}`]);
};
const leadRow = (body) => {
  const r = pick(body, ['firstName', 'lastName', 'email', 'interests', 'programmeId', 'campusId', 'intakeId', 'source', 'sourceDetail', 'campaignId']);
  if (body.phone !== undefined) r.phone = normalPhone(body.phone);
  return r;
};
// An intake settles the programme and campus.
const fillFromIntake = async (trx, r) => {
  if (!r.intake_id) return;
  const i = found(await trx('intakes').where({ id: r.intake_id }).first('programme_id', 'campus_id'), 'Intake');
  Object.assign(r, i);
};

export const receiveEnquiry = (body, visitor) => db.transaction(async (trx) => {
  const r = { ...leadRow({ ...body, source: undefined, campaignId: undefined, sourceDetail: undefined }), source: 'website' };
  const utm = pick(body.utm ?? {}, ['source', 'medium', 'campaign']);
  // The form is public: refer only to what the public can see.
  if (r.programme_id && !(await trx('programmes').where({ id: r.programme_id, status: 'active' }).first())) throw new HttpError(400, 'Choose a programme from the list');
  if (r.campus_id && !(await trx('campuses').where({ id: r.campus_id, status: 'active' }).first())) throw new HttpError(400, 'Choose a campus from the list');
  if (r.intake_id && !(await trx('intakes').where({ id: r.intake_id, status: 'open' }).first())) throw new HttpError(400, 'Choose an intake from the list');
  await fillFromIntake(trx, r);
  await lockContacts(trx, r);
  const { same, similar } = await findSame(trx, r);
  let lead = same;
  if (same) {
    // Anyone can type someone else's details here, so what we already hold is never overwritten.
    if (same.stage === 'not_proceeding' && !same.application_id) {
      await trx('leads').where({ id: same.id }).update({ stage: 'new', stage_changed_at: trx.fn.now(), not_proceeding_reason: null });
      await log(trx, same.id, 'stage', { body: 'not_proceeding -> new (enquired again)' });
    }
  } else {
    const campaign = utm.campaign && await trx('campaigns').where({ code: utm.campaign }).first('id');
    [lead] = await trx('leads').insert({ ...r, utm: JSON.stringify(utm), campaign_id: campaign?.id ?? null, possible_duplicate_of: similar?.id ?? null }).returning('*');
  }
  await log(trx, lead.id, 'enquiry', { direction: 'in', body: [`${r.first_name} ${r.last_name}`, r.email, r.phone, body.message].filter(Boolean).join('\n') });
  await audit(trx, visitor, 'lead.enquiry_received', 'lead', lead.id);
  if (r.email) {
    // A tick adds consent. Leaving it empty does not remove consent given before.
    if (body.marketingConsent === true) await n.recordMarketingConsent(trx, r.email, true, 'website enquiry form');
    // One acknowledgement a day, so the form cannot be used to flood somebody's mailbox.
    const recent = await trx('notifications').where({ recipient: r.email, template: 'enquiry_received' }).whereRaw("created_at > now() - interval '1 day'").first('id');
    const t = !recent && await n.fromTemplate(trx, 'enquiry_received', { collegeName: (await trx('institution').first('name')).name });
    if (t) await n.notifyAddress(trx, r.email, 'enquiry_received', t.subject, t.body, { category: t.category });
  }
  if (lead.assigned_to) await n.notify(trx, lead.assigned_to, 'lead_enquired_again', 'An enquirer has written again', `${lead.first_name} ${lead.last_name} has sent another enquiry. Open their record to read it.`);
});

export const createLead = (actor, body) => db.transaction(async (trx) => {
  const r = leadRow(body);
  if (!r.email && !r.phone) throw new HttpError(400, 'Give an email address or a phone number');
  await fillFromIntake(trx, r);
  assertCan(actor, 'leads.manage', await scopeFor(trx, r));
  await lockContacts(trx, r);
  const { same, similar } = await findSame(trx, r);
  if (same) {
    const visible = await query(trx).where('l.id', same.id).first();
    throw new HttpError(409, 'This person already has an enquiry record', mayUse(actor, visible, 'leads.read') ? { leadId: same.id } : undefined);
  }
  const [l] = await trx('leads').insert({ ...r, created_by: actor.id, possible_duplicate_of: similar?.id ?? null, assigned_to: body.assignToMe ? actor.id : null }).returning('*');
  await log(trx, l.id, 'enquiry', { direction: 'in', body: body.message ?? null }, actor);
  if (r.email && body.marketingConsent === true) await n.recordMarketingConsent(trx, r.email, true, `recorded by staff (${r.source})`, actor.id);
  await audit(trx, actor, 'lead.created', 'lead', l.id, { after: { source: l.source } });
  return l.id;
});

const filtered = (actor, f, permission = 'leads.read') => {
  const q = query().whereNull('l.erased_at');
  q.where((w) => { w.where((s) => scopeQuery(s, actor, permission, SCOPE)); if (has(actor, permission)) w.orWhere('l.assigned_to', actor.id); });
  for (const [k, col] of [['stage', 'l.stage'], ['source', 'l.source'], ['programmeId', 'l.programme_id'], ['campusId', 'l.campus_id'], ['intakeId', 'l.intake_id'], ['campaignId', 'l.campaign_id']]) if (f[k]) q.where(col, f[k]);
  if (f.assignedTo === 'me') q.where('l.assigned_to', actor.id);
  else if (f.assignedTo === 'nobody') q.whereNull('l.assigned_to');
  else if (f.assignedTo) q.where('l.assigned_to', f.assignedTo);
  if (f.due === 'true') q.where('l.follow_up_at', '<=', db.fn.now());
  if (f.from) q.where('l.created_at', '>=', f.from);
  if (f.to) q.whereRaw('l.created_at < ?::date + 1', [f.to]);
  if (f.search) { const s = like(f.search); q.where((w) => w.whereRaw("l.first_name || ' ' || l.last_name ILIKE ?", [s]).orWhereILike('l.email', s).orWhereILike('l.phone', s)); }
  return q;
};
export const listLeads = (actor, f) => paginate(filtered(actor, f), f, [{ column: 'l.created_at', order: 'desc' }, 'l.id']);

export const getLead = async (actor, id) => {
  const l = await open(db, actor, id, 'leads.read');
  const activities = await db('lead_activities as a').leftJoin('users as u', 'u.id', 'a.created_by').leftJoin('persons as p', 'p.id', 'u.person_id').where('a.lead_id', id)
    .orderBy('a.id', 'desc').select('a.*', db.raw("p.first_name || ' ' || p.last_name as author"));
  const marketingConsent = l.email ? await n.hasMarketingConsent(db, l.email) : false;
  return { ...l, activities, marketing_consent: marketingConsent, whatsapp_link: l.phone && `https://wa.me/${l.phone.slice(1)}` };
};

export const updateLead = (actor, id, body) => db.transaction(async (trx) => {
  const before = await lock(trx, actor, id);
  const patch = { ...leadRow({ ...body, source: undefined }), ...pick(body, ['followUpAt', 'followUpNote']) };
  await fillFromIntake(trx, patch);
  if (patch.follow_up_at !== undefined) patch.reminded_at = null;
  if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to update');
  const next = { ...before, ...patch };
  if (!next.email && !next.phone) throw new HttpError(400, 'Keep an email address or a phone number');
  if (before.assigned_to !== actor.id) assertCan(actor, 'leads.manage', await scopeFor(trx, next));
  // Names of fields only: the audit trail cannot be erased, and an enquirer's details must be.
  await trx('leads').where({ id }).update(patch);
  await audit(trx, actor, 'lead.updated', 'lead', id, { after: { fields: Object.keys(patch) } });
});

export const setStage = (actor, id, { stage, reason }) => db.transaction(async (trx) => {
  const l = await lock(trx, actor, id);
  if (l.application_id && l.stage !== 'not_proceeding') throw new HttpError(409, 'This person has applied, so the stage follows their application');
  if (stage === 'not_proceeding' && !reason) throw new HttpError(400, 'Say why they are not proceeding');
  await trx('leads').where({ id }).update({ stage, stage_changed_at: trx.fn.now(), not_proceeding_reason: stage === 'not_proceeding' ? reason : null });
  await log(trx, id, 'stage', { body: `${l.stage} -> ${stage}${reason ? `: ${reason}` : ''}` }, actor);
  await audit(trx, actor, 'lead.stage_changed', 'lead', id, { before: { stage: l.stage }, after: { stage } });
});

const CONTACT = ['call', 'whatsapp', 'email', 'sms', 'meeting'];
const contacted = async (trx, actor, l) => {
  await trx('leads').where({ id: l.id }).update({ first_contacted_at: trx.raw('coalesce(first_contacted_at, now())') });
  if (l.stage !== 'new') return;
  await trx('leads').where({ id: l.id }).update({ stage: 'contacted', stage_changed_at: trx.fn.now() });
  await log(trx, l.id, 'stage', { body: 'new -> contacted' }, actor);
};
export const addActivity = (actor, id, body) => db.transaction(async (trx) => {
  const l = await lock(trx, actor, id);
  await log(trx, id, body.type, { ...pick(body, ['direction', 'outcome', 'body']), occurred_at: body.occurredAt ?? trx.fn.now() }, actor);
  if (CONTACT.includes(body.type) && body.direction !== 'in') await contacted(trx, actor, l);
  if (body.followUpAt !== undefined) await trx('leads').where({ id }).update({ follow_up_at: body.followUpAt, follow_up_note: body.followUpNote ?? null, reminded_at: null });
});

export const assign = (actor, id, userId) => db.transaction(async (trx) => {
  const l = await lock(trx, actor, id, 'leads.assign');
  const user = userId && await trx('users').where({ id: userId, status: 'active' }).first('id');
  if (userId && (!user || !(await loadGrants(userId, trx)).some((g) => g.permissions.includes('leads.manage')))) throw new HttpError(400, 'Choose an active member of staff who handles enquiries');
  await trx('leads').where({ id }).update({ assigned_to: userId ?? null });
  await log(trx, id, 'assignment', { body: userId ? null : 'Unassigned' }, actor);
  await audit(trx, actor, 'lead.assigned', 'lead', id, { before: { assignedTo: l.assigned_to }, after: { assignedTo: userId ?? null } });
  if (userId && userId !== actor.id) await n.notify(trx, userId, 'lead_assigned', 'An enquiry has been assigned to you', `${l.first_name} ${l.last_name} is now yours to follow up.`);
});

// Email is sent from here. WhatsApp is click-to-chat: this returns a link that opens the officer's own WhatsApp with the text filled in.
export const sendTemplate = (actor, id, { template, channel }) => db.transaction(async (trx) => {
  const l = await lock(trx, actor, id);
  const address = channel === 'email' ? l.email : l.phone;
  if (!address) throw new HttpError(409, `This person has no ${channel === 'email' ? 'email address' : 'phone number'}`);
  const me = await trx('persons').where({ id: actor.personId }).first('first_name', 'last_name');
  const t = await n.fromTemplate(trx, template, {
    firstName: l.first_name, programme: l.programme_name ?? 'our programmes', campus: l.campus_name ?? 'our campus', officerName: `${me.first_name} ${me.last_name}`,
    collegeName: (await trx('institution').first('name')).name,
  });
  if (!t || !['admissions', 'marketing'].includes(t.category)) throw new HttpError(400, 'Choose an approved admissions or marketing template');
  if (t.category === 'marketing' && !(l.email && await n.hasMarketingConsent(trx, l.email))) throw new HttpError(409, 'This person has not agreed to receive marketing messages');
  if (channel === 'email') {
    await n.notifyAddress(trx, l.email, template, t.subject, t.body, { category: t.category });
    await contacted(trx, actor, l);
  }
  await log(trx, id, channel, { direction: 'out', outcome: channel === 'email' ? 'queued' : 'link opened', body: t.body }, actor);
  return channel === 'email' ? { queued: true } : { link: `https://wa.me/${l.phone.slice(1)}?text=${encodeURIComponent(t.body)}` };
});

export const merge = (actor, id, intoId) => db.transaction(async (trx) => {
  if (id === intoId) throw new HttpError(400, 'Choose a different record to keep');
  await trx('leads').whereIn('id', [id, intoId]).orderBy('id').forUpdate();
  const [from, into] = [await open(trx, actor, id, 'leads.assign'), await open(trx, actor, intoId, 'leads.assign')];
  if (from.application_id && into.application_id) throw new HttpError(409, 'Both records have an application, so they cannot be merged');
  const keep = {};
  for (const k of ['email', 'phone', 'interests', 'programme_id', 'campus_id', 'intake_id', 'campaign_id', 'assigned_to', 'first_contacted_at']) keep[k] = into[k] ?? from[k];
  if (from.application_id) Object.assign(keep, { application_id: from.application_id, stage: from.stage, stage_changed_at: trx.fn.now() });
  await trx('leads').where({ id }).update({ merged_into: intoId, application_id: null });
  await trx('leads').where({ merged_into: id }).update({ merged_into: intoId });
  await trx('leads').where({ possible_duplicate_of: id }).update({ possible_duplicate_of: null });
  await trx('leads').where({ id: intoId }).update({ ...keep, possible_duplicate_of: null });
  await trx('lead_activities').where({ lead_id: id }).update({ lead_id: intoId });
  await log(trx, intoId, 'merge', { body: `${from.first_name} ${from.last_name} merged into this record` }, actor);
  await audit(trx, actor, 'lead.merged', 'lead', id, { after: { mergedInto: intoId } });
});

export const stats = async (actor, f) => {
  const base = () => db.from(filtered(actor, f).as('x'));
  const by = (col) => base().groupBy(col).select(`${col} as name`).count({ total: '*' })
    .select(db.raw('count(*) FILTER (WHERE application_id IS NOT NULL) AS applied'), db.raw("count(*) FILTER (WHERE stage = 'registered') AS registered"),
      db.raw("round(100.0 * count(*) FILTER (WHERE application_id IS NOT NULL) / count(*), 1) AS applied_percent"), db.raw("round(100.0 * count(*) FILTER (WHERE stage = 'registered') / count(*), 1) AS registered_percent")).orderBy('total', 'desc');
  const [stages, sources, campaigns, programmes, officers, totals] = await Promise.all([
    base().groupBy('stage').select('stage as name').count({ total: '*' }), by('source'), by('campaign_name'), by('programme_name'), by('assigned_name'),
    base().count({ total: '*' }).select(db.raw("count(*) FILTER (WHERE assigned_to IS NULL AND stage = 'new') AS waiting"), db.raw('count(*) FILTER (WHERE follow_up_at <= now()) AS follow_ups_due'),
      db.raw('round((percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM first_contacted_at - created_at)) / 3600)::numeric, 1) AS median_hours_to_first_contact')).first(),
  ]);
  return { generatedAt: new Date(), totals, stages, sources, campaigns, programmes, officers };
};

export const exportLeads = async (actor, f) => {
  const rows = await filtered(actor, f, 'leads.export').orderBy('l.created_at').limit(20_000);
  await audit(db, actor, 'lead.exported', 'lead', null, { after: { filters: { ...f, search: undefined }, rows: rows.length } });
  return toCsv(rows, ['first_name', 'last_name', 'email', 'phone', 'programme_name', 'campus_name', 'source', 'source_detail', 'campaign_name', 'stage', 'not_proceeding_reason', 'assigned_name', 'follow_up_at', 'first_contacted_at', 'created_at']);
};

// Reminds each officer once when a follow-up falls due.
export const remindFollowUps = () => db.transaction(async (trx) => {
  const due = await trx('leads').whereNotNull('assigned_to').whereNull('reminded_at').whereNull('merged_into').whereNull('erased_at').where('follow_up_at', '<=', trx.fn.now()).limit(200).forUpdate().skipLocked();
  for (const l of due) {
    await n.notify(trx, l.assigned_to, 'lead_follow_up_due', `Follow up with ${l.first_name} ${l.last_name}`, l.follow_up_note || 'The follow-up you planned is due now.');
    await trx('leads').where({ id: l.id }).update({ reminded_at: trx.fn.now() });
  }
  return due.length;
});

// ---- Campaigns ----

export const saveCampaign = (actor, id, body) => db.transaction(async (trx) => {
  const row = pick(body, ['code', 'name', 'channel', 'startsOn', 'endsOn', 'budget', 'notes', 'status']);
  const [c] = id ? await trx('campaigns').where({ id }).update(row).returning('*') : await trx('campaigns').insert(row).returning('*');
  found(c, 'Campaign');
  await audit(trx, actor, id ? 'campaign.updated' : 'campaign.created', 'campaign', c.id, { after: c });
  return c;
});
