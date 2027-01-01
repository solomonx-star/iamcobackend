// Reports to regulators, built from approved templates, and rules on how long records are kept.
// No agency's official form is built in: staff enter the template and where its requirements come from, and a second person approves it.
import db from '../config/db.js';
import { find, lock } from '../finance/common.js';
import { render } from '../finance/pdf.js';
import { can } from '../services/access.service.js';
import { registerApproval, requestApproval } from '../services/approval.service.js';
import { audit } from '../services/audit.service.js';
import HttpError from '../utils/httpError.js';
import { paginate, pick } from '../utils/rows.js';
import { measure, GROUPS } from '../reporting/engine.js';
import { groupTable, kpiTable, toXlsx } from '../reporting/exports.js';
import { KPIS } from '../reporting/kpis.js';
import { readRegister, REGISTERS } from '../reporting/registers.js';
import { userName } from './common.js';

export const CATEGORIES = ['programme_approval', 'accreditation', 'staff_qualification', 'curriculum', 'moderation', 'student_outcomes', 'graduation', 'facilities', 'finance', 'other'];

// ---- Templates ----

const text = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const SECTION = {
  text: (s) => text(s.prompt, 2000) || 'needs a prompt',
  kpis: (s) => (Array.isArray(s.codes) && s.codes.length > 0 && s.codes.every((c) => Object.hasOwn(KPIS, c)) && (s.groupBy === undefined || Object.hasOwn(GROUPS, s.groupBy))) || 'needs KPI codes from the catalogue, and groupBy if any must be a known grouping',
  register: (s) => (Object.hasOwn(REGISTERS, s.register ?? '') && !REGISTERS[s.register].needsActor) || 'needs the name of a register',
  evidence: (s) => (Array.isArray(s.categories) && s.categories.length > 0 && s.categories.every((c) => CATEGORIES.includes(c))) || `needs categories from: ${CATEGORIES.join(', ')}`,
};
const KEEP = { text: ['prompt', 'required'], kpis: ['codes', 'groupBy'], register: ['register'], evidence: ['categories', 'required'] };
const cleanSections = (sections) => {
  const keys = new Set();
  return sections.map((s, i) => {
    const at = `Section ${i + 1}`;
    if (!/^\w{1,50}$/.test(s?.key) || keys.has(s.key)) throw new HttpError(400, `${at} needs its own key of letters, digits and underscores`);
    keys.add(s.key);
    if (!text(s.title, 300)) throw new HttpError(400, `${at} needs a title`);
    if (!Object.hasOwn(SECTION, s.type ?? '')) throw new HttpError(400, `${at} must have type: ${Object.keys(SECTION).join(', ')}`);
    const ok = SECTION[s.type](s);
    if (ok !== true) throw new HttpError(400, `${at} ${ok}`);
    return { key: s.key, title: s.title, type: s.type, ...Object.fromEntries(KEEP[s.type].filter((k) => s[k] !== undefined).map((k) => [k, k === 'required' ? Boolean(s[k]) : s[k]])) };
  });
};
export const sectionChoices = () => ({
  types: Object.keys(SECTION), kpis: Object.values(KPIS).map(({ code, name }) => ({ code, name })), groupings: Object.keys(GROUPS),
  registers: Object.entries(REGISTERS).filter(([, r]) => !r.needsActor).map(([name, r]) => ({ name, title: r.title, aboutPeople: Boolean(r.people) })), evidenceCategories: CATEGORIES,
});
export const listTemplates = ({ status }) => db('report_templates as t').modify((q) => { if (status) q.where('t.status', status); }).orderBy(['t.code', { column: 't.version', order: 'desc' }]).select('t.*', { prepared_by: userName('t.created_by') });
// Saving under a code whose latest version is approved starts the next version.
export const saveTemplate = (actor, body) => db.transaction(async (trx) => {
  await trx.raw("SELECT pg_advisory_xact_lock(hashtext('report_template:' || lower(?)))", [body.code]);
  const last = await trx('report_templates').where({ code: body.code }).orderBy('version', 'desc').first();
  if (last?.status === 'submitted') throw new HttpError(409, 'This template is waiting for approval');
  const row = { ...pick(body, ['name', 'agency', 'requirementSource']), sections: JSON.stringify(cleanSections(body.sections)), created_by: actor.id };
  const [saved] = last?.status === 'draft' ? await trx('report_templates').where({ id: last.id }).update(row).returning('*')
    : await trx('report_templates').insert({ ...row, code: body.code, version: (last?.version ?? 0) + 1 }).returning('*');
  await audit(trx, actor, 'report_template.saved', 'report_template', saved.id, { before: last?.status === 'draft' ? last : undefined, after: saved });
  return saved;
});
export const submitTemplate = (actor, id, reason) => db.transaction(async (trx) => {
  const t = await lock(trx, 'report_templates', id, 'Template');
  if (t.status !== 'draft') throw new HttpError(409, `This template is ${t.status}`);
  const r = await requestApproval(trx, actor, { kind: 'report_template.use', entityType: 'report_template', entityId: id, payload: { name: t.name, agency: t.agency, version: t.version, requirementSource: t.requirement_source }, reason });
  await trx('report_templates').where({ id }).update({ status: 'submitted', approval_id: r.id });
  return { approvalId: r.id };
});
registerApproval('report_template.use', {
  permission: 'approve.regulatory_report',
  apply: async (trx, r) => {
    const t = await lock(trx, 'report_templates', r.entity_id, 'Template');
    await trx('report_templates').where({ code: t.code, status: 'approved' }).update({ status: 'retired' });
    await trx('report_templates').where({ id: t.id }).update({ status: 'approved' });
  },
  reject: (trx, r) => trx('report_templates').where({ id: r.entity_id }).update({ status: 'draft', approval_id: null }),
});

// ---- Reports ----

const withTemplate = (conn = db) => conn('regulatory_reports as r').join('report_templates as t', 't.id', 'r.template_id');
const attached = (conn, id) => conn('report_evidence as x').join('evidence_items as v', 'v.id', 'x.evidence_id').where('x.report_id', id).orderBy('v.title').select('v.id', 'v.category', 'v.title', 'v.issued_by', 'v.reference_number', 'v.issued_on', 'v.expires_on', 'v.is_confidential');
// Figures cover the whole College, whoever prepares the report: an approver checks them before they leave.
const build = async (conn, r, sections) => {
  const f = { from: r.period_from, to: r.period_to };
  const evidence = await attached(conn, r.id);
  const result = [];
  for (const s of sections) {
    const part = { key: s.key, title: s.title, type: s.type };
    if (s.type === 'text') result.push({ ...part, prompt: s.prompt, text: r.answers[s.key] ?? null });
    else if (s.type === 'kpis') result.push({ ...part, groupBy: s.groupBy ?? null, kpis: (await measure(s.codes, f, { groupBy: s.groupBy })).map(({ code, name, unit, formula, time, value, numerator, denominator, groups, message }) => ({ code, name, unit, formula, time, value, numerator, denominator, groups, message })) });
    else if (s.type === 'register') { const { columns, rows, aboutPeople } = await readRegister(null, s.register, f); result.push({ ...part, register: s.register, aboutPeople, columns, rows }); }
    else result.push({ ...part, evidence: evidence.filter((v) => s.categories.includes(v.category)) });
  }
  return { builtAt: new Date(), sections: result };
};
const missing = (content, sections) => sections.flatMap((s, i) => {
  const part = content.sections[i];
  if (s.type === 'text') return s.required && !part.text ? [`"${s.title}" has no answer`] : [];
  if (s.type !== 'evidence') return [];
  const today = new Date().toISOString().slice(0, 10);
  return s.categories.filter((c) => s.required && !part.evidence.some((v) => v.category === c && (!v.expires_on || v.expires_on >= today))).map((c) => `"${s.title}" has no current evidence of: ${c.replace(/_/g, ' ')}`);
});
// Named lists stay with the people who may open those records. Others see how many rows there are.
const forReader = (actor, content) => content && {
  ...content, sections: content.sections.map((s) => (s.type === 'register' && s.aboutPeople && !can(actor, REGISTERS[s.register]?.permission) ? { ...s, rows: [], rowCount: s.rows.length, hidden: true } : s.type === 'register' ? { ...s, rowCount: s.rows.length } : s)),
};
const assertAll = (actor) => { if (!can(actor, 'quality.read')) throw new HttpError(403, 'Access denied'); };

export const listReports = (actor, f) => {
  assertAll(actor);
  return paginate(withTemplate().modify((q) => { if (f.status) q.where('r.status', f.status); }).select('r.id', 'r.title', 'r.period_from', 'r.period_to', 'r.due_on', 'r.status', 'r.sent_on', 'r.agency_reference', 't.name as template', 't.version as template_version', 't.agency', { prepared_by: userName('r.created_by') }), f, [{ column: 'r.created_at', order: 'desc' }, 'r.id']);
};
const getRow = async (id, conn = db) => {
  const r = await withTemplate(conn).where('r.id', id).first('r.*', 't.sections', 't.name as template', 't.agency', 't.version as template_version');
  if (!r) throw new HttpError(404, 'Report not found');
  return r;
};
// A draft is worked out again each time. After that the saved figures are shown.
export const getReport = async (actor, id) => {
  assertAll(actor);
  const r = await getRow(id);
  const content = r.content ?? await build(db, r, r.sections);
  if (content.sections.some((s) => s.aboutPeople && can(actor, REGISTERS[s.register]?.permission))) await audit(db, actor, 'regulatory_report.opened', 'regulatory_report', id);
  const { answers: _, ...report } = r; // the answers are in the content, by section
  return { ...report, content: forReader(actor, content), evidence: await attached(db, id), missing: r.status === 'draft' ? missing(content, r.sections) : [] };
};
export const createReport = (actor, body) => db.transaction(async (trx) => {
  const t = await find(trx, 'report_templates', body.templateId, 'Template');
  if (t.status !== 'approved') throw new HttpError(409, 'Only an approved template can be used');
  if (body.periodTo < body.periodFrom) throw new HttpError(400, 'The period ends before it starts');
  const [r] = await trx('regulatory_reports').insert({ ...pick(body, ['templateId', 'title', 'periodFrom', 'periodTo', 'dueOn']), created_by: actor.id }).returning('*');
  await audit(trx, actor, 'regulatory_report.created', 'regulatory_report', r.id, { after: { title: r.title, periodFrom: r.period_from, periodTo: r.period_to } });
  return r;
});
const draft = async (trx, id) => {
  await lock(trx, 'regulatory_reports', id, 'Report');
  const r = await getRow(id, trx);
  if (r.status !== 'draft') throw new HttpError(409, `This report is ${r.status}`);
  return r;
};
export const editReport = (actor, id, { title, dueOn, answers, evidenceIds }) => db.transaction(async (trx) => {
  const r = await draft(trx, id);
  const known = new Set(r.sections.filter((s) => s.type === 'text').map((s) => s.key));
  for (const [k, v] of Object.entries(answers ?? {})) if (!known.has(k) || (v !== null && (typeof v !== 'string' || v.length > 20_000))) throw new HttpError(400, `"${k}" is not a text section of this report, or its answer is too long`);
  const row = { ...pick({ title, dueOn }, ['title', 'dueOn']), ...(answers ? { answers: JSON.stringify({ ...r.answers, ...answers }) } : {}) };
  if (Object.keys(row).length) await trx('regulatory_reports').where({ id }).update(row);
  if (evidenceIds) {
    const list = [...new Set(evidenceIds)];
    if ((await trx('evidence_items').whereIn('id', list).whereNull('archived_at')).length !== list.length) throw new HttpError(400, 'An evidence item does not exist or was replaced');
    await trx('report_evidence').where({ report_id: id }).del();
    if (list.length) await trx('report_evidence').insert(list.map((e) => ({ report_id: id, evidence_id: e })));
  }
  await audit(trx, actor, 'regulatory_report.edited', 'regulatory_report', id, { after: { title, dueOn, answers: answers && Object.keys(answers), evidenceIds } });
});
export const submitReport = (actor, id, reason) => db.transaction(async (trx) => {
  const r = await draft(trx, id);
  const content = await build(trx, r, r.sections);
  const gaps = missing(content, r.sections);
  if (gaps.length) throw new HttpError(409, `The report is not complete: ${gaps.join('; ')}`);
  const a = await requestApproval(trx, actor, { kind: 'regulatory_report.send', entityType: 'regulatory_report', entityId: id, payload: { title: r.title, agency: r.agency, periodFrom: r.period_from, periodTo: r.period_to }, reason });
  await trx('regulatory_reports').where({ id }).update({ status: 'submitted', content: JSON.stringify(content), approval_id: a.id });
  return { approvalId: a.id };
});
registerApproval('regulatory_report.send', {
  permission: 'approve.regulatory_report',
  apply: (trx, r) => trx('regulatory_reports').where({ id: r.entity_id }).update({ status: 'approved' }),
  reject: (trx, r) => trx('regulatory_reports').where({ id: r.entity_id }).update({ status: 'draft', content: null, approval_id: null }),
});
export const recordSending = (actor, id, body) => db.transaction(async (trx) => {
  const r = await lock(trx, 'regulatory_reports', id, 'Report');
  if (!['approved', 'sent'].includes(r.status)) throw new HttpError(409, 'Only an approved report can be sent');
  const row = r.status === 'sent' ? pick(body, ['agencyReference', 'agencyResponse']) : { ...pick(body, ['sentOn', 'sentHow', 'agencyReference', 'agencyResponse']), status: 'sent', sent_by: actor.id };
  if (r.status === 'approved' && (!row.sent_on || !row.sent_how)) throw new HttpError(400, 'Give sentOn and sentHow');
  if (!Object.keys(row).length) throw new HttpError(400, 'Give agencyReference or agencyResponse');
  const [after] = await trx('regulatory_reports').where({ id }).update(row).returning(['id', 'status', 'sent_on', 'sent_how', 'agency_reference', 'agency_response']);
  await audit(trx, actor, r.status === 'sent' ? 'regulatory_report.answered' : 'regulatory_report.sent', 'regulatory_report', id, { after });
  return after;
});

// The file for the regulator. A watermark-style banner marks anything that is not approved.
const cols = (t) => t.columns.map((c) => ({ label: c.label, width: c.width ?? 3, right: ['number', 'money'].includes(c.type), value: (r) => { const v = r[c.key]; return v === null || v === undefined ? '' : c.type === 'date' ? String(v).slice(0, 10) : c.type === 'boolean' ? (v ? 'Yes' : 'No') : typeof v === 'number' ? v.toLocaleString('en-US', { maximumFractionDigits: 2 }) : v; } }));
export const reportPdf = async (actor, id) => {
  const r = JSON.parse(JSON.stringify(await getReport(actor, id)));
  await audit(db, actor, 'report.exported', 'regulatory_report', id, { after: { format: 'pdf', status: r.status } });
  const sections = r.content.sections.flatMap((s) => {
    if (s.type === 'text') return [{ heading: s.title, text: s.text || 'No answer.' }];
    if (s.type === 'evidence') return [{ heading: s.title, text: s.evidence.map((v) => [v.title, v.issued_by, v.reference_number, v.expires_on && `valid until ${v.expires_on}`].filter(Boolean).join(', ')).join('\n') || 'None attached.' }];
    if (s.type === 'register') return [s.hidden ? { heading: s.title, text: `${s.rowCount} records. Your role does not let you open this list.` } : s.rows.length ? { heading: s.title, columns: cols(s), rows: s.rows } : { heading: s.title, text: 'No records.' }];
    if (s.groupBy) return s.kpis.map((k) => (k.groups ? { heading: `${s.title}: ${k.name}`, columns: cols(groupTable(k)), rows: k.groups } : { heading: `${s.title}: ${k.name}`, text: k.message }));
    const t = kpiTable(s.kpis);
    return [{ heading: s.title, columns: cols(t), rows: t.rows }];
  });
  return render({
    title: r.title, landscape: r.content.sections.some((s) => s.columns?.length > 6), banner: ['approved', 'sent'].includes(r.status) ? undefined : 'DRAFT. NOT APPROVED FOR SENDING',
    details: [['Prepared for', r.agency], ['Template', `${r.template}, version ${r.template_version}`], ['Period', `${r.period_from} to ${r.period_to}`], ['Figures worked out', r.content.builtAt.slice(0, 16).replace('T', ' ')]], sections,
  });
};
// One register of the report as a spreadsheet, because agencies often ask for lists that way.
export const reportRegister = async (actor, id, key) => {
  const r = JSON.parse(JSON.stringify(await getReport(actor, id)));
  const s = r.content.sections.find((x) => x.key === key && x.type === 'register');
  if (!s) throw new HttpError(404, 'List not found');
  if (s.hidden) throw new HttpError(403, 'Access denied');
  await audit(db, actor, 'report.exported', 'regulatory_report', id, { after: { format: 'xlsx', section: key, rows: s.rows.length, status: r.status } });
  return toXlsx(s.columns, s.rows);
};

// ---- How long records are kept ----

export const listRules = () => db('retention_rules as r').orderBy(['r.record_type', { column: 'r.created_at', order: 'desc' }]).select('r.*', { proposed_by: userName('r.created_by') });
export const proposeRule = (actor, body) => db.transaction(async (trx) => {
  const [r] = await trx('retention_rules').insert({ ...pick(body, ['recordType', 'keepMonths', 'countedFrom', 'basis', 'disposalMethod', 'settingKey']), created_by: actor.id }).returning('*');
  const a = await requestApproval(trx, actor, { kind: 'retention.rule', entityType: 'retention_rule', entityId: r.id, payload: { recordType: r.record_type, keepMonths: r.keep_months, basis: r.basis }, reason: body.reason });
  await trx('retention_rules').where({ id: r.id }).update({ approval_id: a.id });
  return { ...r, approval_id: a.id };
});
registerApproval('retention.rule', {
  permission: 'approve.retention',
  apply: async (trx, a, actor) => {
    const r = await lock(trx, 'retention_rules', a.entity_id, 'Rule');
    await trx('retention_rules').whereRaw('lower(record_type) = lower(?)', [r.record_type]).where({ status: 'approved' }).update({ status: 'replaced' });
    await trx('retention_rules').where({ id: r.id }).update({ status: 'approved' });
    if (!r.setting_key) return;
    // The nightly clean-up reads this setting, so the approved rule is what it applies.
    const before = await trx('settings').where({ key: r.setting_key }).forUpdate().first('value');
    await trx('settings').where({ key: r.setting_key }).update({ value: JSON.stringify(r.keep_months), updated_by: actor.id, updated_at: trx.fn.now() });
    await audit(trx, actor, 'setting.updated', 'setting', r.setting_key, { before, after: { value: r.keep_months } });
  },
  reject: (trx, a) => trx('retention_rules').where({ id: a.entity_id }).update({ status: 'rejected' }),
});
export const listDisposals = (f) => paginate(db('disposals as d').join('retention_rules as r', 'r.id', 'd.rule_id').modify((q) => { if (f.status) q.where('d.status', f.status); }).select('d.*', 'r.record_type', { proposed_by: userName('d.created_by') }), f, [{ column: 'd.created_at', order: 'desc' }, 'd.id']);
// A record of paper or exported files destroyed. The system deletes nothing here by itself.
export const proposeDisposal = (actor, body) => db.transaction(async (trx) => {
  const rule = await find(trx, 'retention_rules', body.ruleId, 'Rule');
  if (rule.status !== 'approved') throw new HttpError(409, 'The rule is not in force');
  const { ok } = (await trx.raw("SELECT (?::date + ? * interval '1 month')::date <= current_date AS ok", [body.recordsTo, rule.keep_months])).rows[0];
  if (!ok) throw new HttpError(409, `These records must be kept for ${rule.keep_months} months, counted from: ${rule.counted_from}`);
  if (body.recordsFrom > body.recordsTo) throw new HttpError(400, 'The records end before they start');
  const [d] = await trx('disposals').insert({ ...pick(body, ['ruleId', 'description', 'recordsFrom', 'recordsTo', 'quantity']), created_by: actor.id }).returning('*');
  const a = await requestApproval(trx, actor, { kind: 'retention.disposal', entityType: 'disposal', entityId: d.id, payload: { description: d.description, recordsTo: d.records_to, quantity: d.quantity }, reason: body.reason });
  await trx('disposals').where({ id: d.id }).update({ approval_id: a.id });
  return { ...d, approval_id: a.id };
});
registerApproval('retention.disposal', {
  permission: 'approve.retention',
  apply: (trx, a) => trx('disposals').where({ id: a.entity_id }).update({ status: 'approved' }),
  reject: (trx, a) => trx('disposals').where({ id: a.entity_id }).update({ status: 'rejected' }),
});
export const recordDisposal = (actor, id, body) => db.transaction(async (trx) => {
  const d = await lock(trx, 'disposals', id, 'Disposal');
  if (d.status !== 'approved') throw new HttpError(409, `This disposal is ${d.status}`);
  const [after] = await trx('disposals').where({ id }).update({ ...pick(body, ['doneOn', 'method', 'witnessedBy']), status: 'done', done_by: actor.id }).returning('*');
  await audit(trx, actor, 'records.disposed', 'disposal', id, { after });
  return after;
});
