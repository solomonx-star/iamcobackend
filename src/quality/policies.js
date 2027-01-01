// Policies: versions approved by a second person, who may read them, and who has acknowledged them.
import db from '../config/db.js';
import { find, fullNameSql, lock, today } from '../finance/common.js';
import { has } from '../services/access.service.js';
import { registerApproval, requestApproval } from '../services/approval.service.js';
import { audit } from '../services/audit.service.js';
import { saveFile } from '../services/file.service.js';
import { notify } from '../services/notification.service.js';
import { registerPersonalData } from '../services/privacy.service.js';
import HttpError from '../utils/httpError.js';
import { pick } from '../utils/rows.js';
import { assertStaff, userName } from './common.js';

const FIELDS = ['code', 'title', 'category', 'ownerId', 'access', 'roleCodes', 'needsAcknowledgement', 'reviewMonths'];
const manages = (actor) => has(actor, 'policies.manage') || has(actor, 'approve.policy');
const FOR = 'policy_is_for(p.access, p.role_codes, ?)';

registerPersonalData('policyAcknowledgements', (c, s) => s.userId && c('policy_acknowledgements as k').join('policy_versions as v', 'v.id', 'k.version_id').join('policies as p', 'p.id', 'v.policy_id').where('k.user_id', s.userId).select('p.title', 'v.version', 'k.acknowledged_at'));

// What the person may read, with what they still have to acknowledge.
export const library = (actor, { category }) => db('policies_in_force as p').whereRaw(FOR, [actor.id]).modify((q) => { if (category) q.where('p.category', category); })
  .leftJoin('policy_acknowledgements as k', (j) => j.on('k.version_id', 'p.version_id').andOnVal('k.user_id', actor.id)).orderBy(['p.category', 'p.title'])
  .select('p.id', 'p.code', 'p.title', 'p.category', 'p.version', 'p.version_id', 'p.effective_from', 'p.needs_acknowledgement', 'k.acknowledged_at');
export const readPolicy = async (actor, id) => {
  const p = await db('policies_in_force as p').join('policy_versions as v', 'v.id', 'p.version_id').where('p.id', id).whereRaw(FOR, [actor.id])
    .leftJoin('policy_acknowledgements as k', (j) => j.on('k.version_id', 'p.version_id').andOnVal('k.user_id', actor.id))
    .first('p.id', 'p.code', 'p.title', 'p.category', 'p.version', 'p.version_id', 'p.effective_from', 'p.review_on', 'p.needs_acknowledgement', 'v.body', 'v.change_summary', 'v.file_id', 'k.acknowledged_at');
  if (!p) throw new HttpError(404, 'Policy not found');
  return p;
};
export const versionFile = async (actor, versionId) => {
  const v = await find(db, 'policy_versions', versionId, 'Policy version');
  if (!manages(actor) && !(await db('policies_in_force as p').where('p.version_id', versionId).whereRaw(FOR, [actor.id]).first('p.id'))) throw new HttpError(404, 'Policy version not found');
  if (!v.file_id) throw new HttpError(404, 'This version has no file');
  return v.file_id;
};
// The version read is named, so nobody can agree to a text that changed while they were reading.
export const acknowledge = (actor, id, versionId) => db.transaction(async (trx) => {
  const p = await trx('policies_in_force as p').where('p.id', id).whereRaw(FOR, [actor.id]).first();
  if (!p) throw new HttpError(404, 'Policy not found');
  if (p.version_id !== versionId) throw new HttpError(409, 'There is a newer version. Read it first');
  const [row] = await trx('policy_acknowledgements').insert({ version_id: versionId, user_id: actor.id }).onConflict().ignore().returning('*');
  if (row) await audit(trx, actor, 'policy.acknowledged', 'policy', id, { after: { version: p.version } });
});

// ---- For those who manage policies ----

export const listPolicies = ({ category, status }) => db('policies as p').leftJoin('policies_in_force as f', 'f.id', 'p.id').modify((q) => {
  if (category) q.where('p.category', category);
  if (status === 'retired') q.whereNotNull('p.retired_at'); else q.whereNull('p.retired_at');
  if (status === 'review_due') q.where('f.review_on', '<', today());
}).orderBy('p.title').select('p.*', 'f.version', 'f.effective_from', 'f.review_on', { owner: userName('p.owner_id') },
  db.raw("(SELECT v.status FROM policy_versions v WHERE v.policy_id = p.id AND v.status <> 'approved') AS next_version"));
export const getPolicy = async (id) => ({ ...(await find(db, 'policies', id, 'Policy')), versions: await db('policy_versions as v').where('v.policy_id', id).orderBy('v.version', 'desc').select('v.*', { prepared_by: userName('v.created_by') }) });
export const savePolicy = (actor, id, body) => db.transaction(async (trx) => {
  const before = id ? await lock(trx, 'policies', id, 'Policy') : null;
  if (before?.retired_at) throw new HttpError(409, 'This policy is retired');
  const row = pick(body, FIELDS);
  if (row.owner_id) await assertStaff(trx, row.owner_id, 'The owner');
  const next = { ...before, ...row };
  if (next.access === 'restricted' && !next.role_codes?.length) throw new HttpError(400, 'Choose at least one role for a restricted policy');
  if (row.role_codes?.length && (await trx('roles').whereIn('code', row.role_codes)).length !== new Set(row.role_codes).size) throw new HttpError(400, 'One of the roles does not exist');
  const [saved] = id ? await trx('policies').where({ id }).update(row).returning('*') : await trx('policies').insert({ ...row, created_by: actor.id }).returning('*');
  await audit(trx, actor, id ? 'policy.updated' : 'policy.created', 'policy', saved.id, { before, after: saved });
  return saved;
});
export const retirePolicy = (actor, id, reason) => db.transaction(async (trx) => {
  const p = await lock(trx, 'policies', id, 'Policy');
  if (p.retired_at) throw new HttpError(409, 'This policy is already retired');
  await trx('policies').where({ id }).update({ retired_at: trx.fn.now(), retired_by: actor.id });
  await audit(trx, actor, 'policy.retired', 'policy', id, { after: { reason } });
});
// One new version is prepared at a time. Saving again changes it until it is sent for approval.
export const saveVersion = (actor, id, body, file) => db.transaction(async (trx) => {
  const p = await lock(trx, 'policies', id, 'Policy');
  if (p.retired_at) throw new HttpError(409, 'This policy is retired');
  const draft = await trx('policy_versions').where({ policy_id: id }).whereNot('status', 'approved').first();
  if (draft?.status === 'submitted') throw new HttpError(409, 'A version is waiting for approval');
  const row = pick(body, ['body', 'changeSummary', 'effectiveFrom', 'reviewOn']);
  if (file) row.file_id = (await saveFile(trx, file, actor.id, { office: true })).id;
  if (!(row.body ?? draft?.body) && !(row.file_id ?? draft?.file_id)) throw new HttpError(400, 'Give the text of the policy or a file');
  if (row.review_on === undefined && p.review_months) row.review_on = trx.raw("(?::date + ? * interval '1 month')::date", [row.effective_from, p.review_months]);
  const { max } = await trx('policy_versions').where({ policy_id: id }).max('version').first();
  const [saved] = draft ? await trx('policy_versions').where({ id: draft.id }).update({ ...row, created_by: actor.id }).returning('*')
    : await trx('policy_versions').insert({ ...row, policy_id: id, version: (max ?? 0) + 1, created_by: actor.id }).returning('*');
  await audit(trx, actor, 'policy.version_saved', 'policy', id, { after: { version: saved.version, effectiveFrom: saved.effective_from } });
  return saved;
});
export const submitVersion = (actor, id, reason) => db.transaction(async (trx) => {
  const p = await lock(trx, 'policies', id, 'Policy');
  const v = await trx('policy_versions').where({ policy_id: id, status: 'draft' }).first();
  if (!v) throw new HttpError(409, 'There is no draft version to send');
  const r = await requestApproval(trx, actor, { kind: 'policy.version', entityType: 'policy_version', entityId: v.id, payload: { policy: p.title, version: v.version, changeSummary: v.change_summary }, reason });
  await trx('policy_versions').where({ id: v.id }).update({ status: 'submitted', approval_id: r.id });
  return { approvalId: r.id };
});
registerApproval('policy.version', {
  permission: 'approve.policy',
  apply: async (trx, r) => {
    // A late approval cannot make a policy apply before anyone approved it.
    const v = await lock(trx, 'policy_versions', r.entity_id, 'Policy version');
    await trx('policy_versions').where({ id: v.id }).update({ status: 'approved', approved_at: trx.fn.now(), effective_from: v.effective_from < today() ? today() : v.effective_from });
    const p = await trx('policies').where({ id: v.policy_id }).first();
    if (!p.needs_acknowledgement) return;
    for (const u of await trx('users as u').where('u.status', 'active').whereRaw('policy_is_for(?, ?, u.id)', [p.access, p.role_codes]).select('u.id')) {
      await notify(trx, u.id, 'policy_to_read', 'A policy to read and accept', `"${p.title}", version ${v.version}, applies from ${v.effective_from < today() ? today() : v.effective_from}. Please read it and confirm in the portal.`);
    }
  },
  reject: (trx, r) => trx('policy_versions').where({ id: r.entity_id }).update({ status: 'draft', approval_id: null }),
});
export const acknowledgements = async (id, { waiting }) => {
  const p = await db('policies_in_force').where({ id }).first();
  if (!p) throw new HttpError(409, 'No version of this policy is in force');
  const rows = await db('users as u').join('persons as n', 'n.id', 'u.person_id').where('u.status', 'active').whereRaw('policy_is_for(?, ?, u.id)', [p.access, p.role_codes])
    .leftJoin('policy_acknowledgements as k', (j) => j.on('k.user_id', 'u.id').andOnVal('k.version_id', p.version_id)).orderBy(['n.last_name', 'n.first_name'])
    .select('u.id', 'u.portal_role', 'k.acknowledged_at', db.raw(`${fullNameSql('n')} AS name`));
  return { version: p.version, needed: rows.length, given: rows.filter((r) => r.acknowledged_at).length, people: waiting === 'true' ? rows.filter((r) => !r.acknowledged_at) : rows };
};
