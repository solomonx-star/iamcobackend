// The steps every import of old records goes through: preview, a second person's approval, load, and undo.
// Each kind of record says in its own file what its columns mean and how a row is checked, loaded and removed.
import db from '../config/db.js';
import { can } from '../services/access.service.js';
import { registerApproval, requestApproval } from '../services/approval.service.js';
import { audit } from '../services/audit.service.js';
import HttpError from '../utils/httpError.js';
import { paginate, toCsv } from '../utils/rows.js';

// kind -> { manage, approve, max, columns, context(conn, rows), check(ctx, row, problems) -> resolved, totals(items), load(trx, actor, batch, items, approval) -> ids, undo(trx, actor, batch, approval) }
// columns: { name: { required?, help } }
const kinds = {};

const kindOf = (name) => {
  if (!kinds[name]) throw new HttpError(404, `There is no import called ${name}. Use one of: ${Object.keys(kinds).join(', ')}`);
  return kinds[name];
};
const enter = (actor, name, { toApprove = false } = {}) => {
  const k = kindOf(name);
  if (!can(actor, k.manage) && !(toApprove && can(actor, k.approve))) throw new HttpError(403, 'Access denied');
  return k;
};

// ---- Reading values ----

export const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s);
// "1,250.50" and "1250.5" are amounts. Anything unclear is refused rather than guessed.
export const readAmount = (s) => (/^-?(\d{1,3}(,\d{3})+|\d{1,12})(\.\d{1,2})?$/.test(s) ? Number(s.replaceAll(',', '')) : null);
export const readYes = (s) => ({ yes: true, y: true, true: true, no: false, n: false, false: false })[s.toLowerCase()] ?? null;
// Finds rows by a code or number, without regard to capitals.
export const byKey = (rows, pick) => new Map(rows.map((r) => [String(pick(r)).toLowerCase(), r]));
export const studentsByNumber = async (conn, rows) => byKey(await conn('students').whereRaw('lower(student_number) = ANY(?)', [[...new Set(rows.map((r) => r.studentNumber.toLowerCase()))]]), (s) => s.student_number);

// mapping: { columns: { "their heading": "ourColumn" }, values: { ourColumn: { "their value": "our value" } } }
const clean = (k, raw, mapping = {}) => {
  const named = {};
  for (const [heading, v] of Object.entries(raw)) named[mapping.columns?.[heading] ?? heading] = v;
  return Object.fromEntries(Object.keys(k.columns).map((c) => {
    const v = String(named[c] ?? '').trim();
    return [c, String(mapping.values?.[c]?.[v] ?? v).trim()];
  }));
};
const checkMapping = (k, mapping) => {
  const unknown = [...Object.values(mapping?.columns ?? {}), ...Object.keys(mapping?.values ?? {})].filter((c) => !Object.hasOwn(k.columns, c));
  if (unknown.length) throw new HttpError(400, `The mapping names columns this import does not have: ${[...new Set(unknown)].join(', ')}`);
};

const checkRows = async (conn, k, rows) => {
  const ctx = { ...await k.context(conn, rows), seen: new Map() };
  return rows.map((r, i) => {
    const errors = [];
    const warnings = [];
    for (const [c, { required }] of Object.entries(k.columns)) {
      if (required && !r[c]) errors.push(`${c} is missing`);
      if (r[c].length > 500) errors.push(`${c} is too long`);
    }
    if (Object.hasOwn(k.columns, 'sourceReference') && !r.sourceReference) warnings.push('sourceReference is missing, so this row cannot be traced back to the old record');
    // A second row with the same key is an error, because one of them must be wrong.
    const once = (key) => { const id = key.join('|').toLowerCase(); if (ctx.seen.has(id)) errors.push(`repeats row ${ctx.seen.get(id)}`); else ctx.seen.set(id, i + 1); };
    const resolved = k.check(ctx, r, { errors, warnings, once });
    return { raw: r, errors, warnings, resolved };
  });
};
const good = (checked) => checked.filter((c) => !c.errors.length);

// ---- Preview ----

export const template = (actor, name) => {
  const k = enter(actor, name);
  return { columns: Object.keys(k.columns), rows: [] };
};
export const describe = (actor, name) => {
  const k = enter(actor, name, { toApprove: true });
  return { kind: name, maxRows: k.max, columns: Object.entries(k.columns).map(([column, c]) => ({ column, required: Boolean(c.required), help: c.help })) };
};
export const listKinds = (actor) => Object.entries(kinds).filter(([, k]) => can(actor, k.manage) || can(actor, k.approve))
  .map(([kind, k]) => ({ kind, canPrepare: can(actor, k.manage), canApprove: can(actor, k.approve) }));

export const preview = (actor, name, { fileName, source, rows: sent, mapping, controlTotals }) => db.transaction(async (trx) => {
  const k = enter(actor, name);
  if (sent.length > k.max) throw new HttpError(400, `Send at most ${k.max} rows at a time`);
  checkMapping(k, mapping);
  const rows = sent.map((r) => clean(k, r, mapping));
  const checked = await checkRows(trx, k, rows);
  const totals = k.totals(good(checked));
  const unknown = Object.keys(controlTotals ?? {}).filter((t) => !Object.hasOwn(totals, t));
  if (unknown.length) throw new HttpError(400, `controlTotals can hold: ${Object.keys(totals).join(', ')}`);
  const [batch] = await trx('import_batches').insert({
    kind: name, file_name: fileName, source, mapping: mapping ? JSON.stringify(mapping) : null, totals: JSON.stringify(totals), control_totals: controlTotals ? JSON.stringify(controlTotals) : null,
    total_rows: rows.length, error_rows: checked.filter((c) => c.errors.length).length, warning_rows: checked.filter((c) => c.warnings.length).length, created_by: actor.id,
  }).returning('*');
  await trx.batchInsert('import_rows', checked.map((c, i) => ({
    batch_id: batch.id, row_number: i + 1, raw: JSON.stringify(c.raw), errors: JSON.stringify(c.errors), warnings: JSON.stringify(c.warnings),
  })), 500);
  await audit(trx, actor, 'import.previewed', 'import_batch', batch.id, { after: { kind: name, fileName, source, rows: rows.length } });
  return view(batch);
});

const differences = (batch) => Object.entries(batch.control_totals ?? {}).filter(([k, v]) => Number(v) !== batch.totals[k]).map(([total, expected]) => ({ total, expected: Number(expected), found: batch.totals[total] }));
const view = (b) => ({ ...b, differences: differences(b) });

const lockBatch = async (trx, name, id, status) => {
  const batch = await trx('import_batches').where({ id, kind: name }).forUpdate().first();
  if (!batch) throw new HttpError(404, 'Import not found');
  if (batch.status !== status) throw new HttpError(409, `This import is ${batch.status.replace('_', ' ')}`);
  return batch;
};
const savedRows = (trx, id) => trx('import_rows').where({ batch_id: id }).orderBy('row_number');

// ---- Approval and loading ----

// Checks every row again, because records may have changed since the preview.
export const submit = (actor, name, id, { reason, skipErrors = false, differenceReason }) => db.transaction(async (trx) => {
  const k = enter(actor, name);
  const batch = await lockBatch(trx, name, id, 'previewed');
  const rows = await savedRows(trx, id);
  const checked = await checkRows(trx, k, rows.map((r) => r.raw));
  const bad = checked.length - good(checked).length;
  if (bad && !skipErrors) {
    throw new HttpError(409, `${bad} of ${rows.length} rows have errors. Fix them, or choose to skip them`, checked.flatMap((c, i) => (c.errors.length ? [{ row: i + 1, message: c.errors.join('; ') }] : [])).slice(0, 500));
  }
  if (bad === rows.length) throw new HttpError(409, 'No row can be imported');
  const totals = k.totals(good(checked));
  const [now] = await trx('import_batches').where({ id }).update({ status: 'submitted', totals: JSON.stringify(totals) }).returning('*');
  const gap = differences(now);
  if (gap.length && !differenceReason) throw new HttpError(409, 'The totals differ from the control totals. Correct the file, or send differenceReason', gap);
  return requestApproval(trx, actor, {
    kind: `import.${name}`, entityType: 'import_batch', entityId: id, reason,
    payload: { fileName: batch.file_name, source: batch.source, totals, differences: gap, differenceReason: differenceReason ?? null, rowsSkipped: bad, skipErrors },
  });
});

const setOutcomes = async (trx, rows, checked, ids) => {
  let n = 0;
  const loaded = { row: [], entity: [] };
  const skipped = { row: [], errors: [] };
  checked.forEach((c, i) => {
    if (c.errors.length) { skipped.row.push(rows[i].id); skipped.errors.push(JSON.stringify(c.errors)); } else { loaded.row.push(rows[i].id); loaded.entity.push(ids[n] ?? null); n += 1; }
  });
  await trx.raw("UPDATE import_rows r SET outcome = 'imported', entity_id = x.entity FROM unnest(?::uuid[], ?::uuid[]) AS x(id, entity) WHERE r.id = x.id", [loaded.row, loaded.entity]);
  await trx.raw("UPDATE import_rows r SET outcome = 'skipped', errors = x.errors::jsonb FROM unnest(?::uuid[], ?::text[]) AS x(id, errors) WHERE r.id = x.id", [skipped.row, skipped.errors]);
  return n;
};

export const registerImport = (name, def) => {
  kinds[name] = def;
  registerApproval(`import.${name}`, {
    permission: def.approve,
    apply: async (trx, r, actor) => {
      const batch = await lockBatch(trx, name, r.entity_id, 'submitted');
      const rows = await savedRows(trx, batch.id);
      const checked = await checkRows(trx, def, rows.map((x) => x.raw));
      const items = good(checked);
      // The approver signed off these totals, so nothing else may be loaded.
      const { totals } = r.payload;
      const found = def.totals(items);
      if (Object.keys(totals).some((t) => totals[t] !== found[t])) throw new HttpError(409, 'Records changed after this import was sent, so its totals no longer hold. Reject it, and have it checked and sent again');
      const imported = await setOutcomes(trx, rows, checked, await def.load(trx, actor, batch, items, r));
      await trx('import_batches').where({ id: batch.id }).update({ status: 'committed', imported_rows: imported, committed_by: actor.id, committed_at: trx.fn.now(), approval_id: r.id });
      await audit(trx, actor, 'import.committed', 'import_batch', batch.id, { after: { kind: name, imported, skipped: rows.length - imported, totals } });
    },
    reject: (trx, r) => trx('import_batches').where({ id: r.entity_id, status: 'submitted' }).update({ status: 'previewed' }),
  });
  registerApproval(`import.${name}.rollback`, {
    permission: def.approve,
    apply: async (trx, r, actor) => {
      const batch = await lockBatch(trx, name, r.entity_id, 'committed');
      await trx.raw("SET LOCAL app.allow_delete = 'import_rollback'");
      await def.undo(trx, actor, batch, r).catch((err) => { throw err.code === '23503' ? new HttpError(409, USED) : err; });
      await trx.raw("SET LOCAL app.allow_delete = ''");
      await trx('import_rows').where({ batch_id: batch.id, outcome: 'imported' }).update({ outcome: 'rolled_back' });
      await trx('import_batches').where({ id: batch.id }).update({ status: 'rolled_back', rolled_back_by: actor.id, rolled_back_at: trx.fn.now(), rollback_approval_id: r.id });
      await audit(trx, actor, 'import.rolled_back', 'import_batch', batch.id, { after: { kind: name, removed: batch.imported_rows, reason: r.reason } });
    },
  });
};
export const USED = 'Some of the imported records have been used since, so this import can no longer be undone';

export const requestRollback = (actor, name, id, reason) => db.transaction(async (trx) => {
  enter(actor, name);
  const batch = await lockBatch(trx, name, id, 'committed');
  return requestApproval(trx, actor, { kind: `import.${name}.rollback`, entityType: 'import_batch', entityId: id, reason, payload: { fileName: batch.file_name, rows: batch.imported_rows, totals: batch.totals } });
});

// A preview nobody needs is emptied, so copies of personal data do not pile up.
export const discard = (actor, name, id) => db.transaction(async (trx) => {
  enter(actor, name);
  await lockBatch(trx, name, id, 'previewed');
  await trx('import_rows').where({ batch_id: id }).del();
  await trx('import_batches').where({ id }).update({ status: 'discarded' });
  await audit(trx, actor, 'import.discarded', 'import_batch', id);
});

// ---- Reading ----

export const list = async (actor, name, f) => {
  enter(actor, name, { toApprove: true });
  const page = await paginate(db('import_batches').where({ kind: name }).select('*'), f, [{ column: 'created_at', order: 'desc' }, 'id']);
  return { ...page, data: page.data.map(view) };
};
const find = async (actor, name, id) => {
  enter(actor, name, { toApprove: true });
  const batch = await db('import_batches').where({ id, kind: name }).first();
  if (!batch) throw new HttpError(404, 'Import not found');
  return batch;
};
export const get = async (actor, name, id) => view(await find(actor, name, id));
export const rows = async (actor, name, id, f) => {
  await find(actor, name, id);
  const q = db('import_rows').where({ batch_id: id }).select('row_number', 'raw', 'errors', 'warnings', 'outcome', 'entity_id');
  if (f.only === 'errors') q.whereRaw("errors <> '[]'");
  if (f.only === 'warnings') q.whereRaw("warnings <> '[]'");
  return paginate(q, f, 'row_number');
};
// Every row with a problem, in the template's own columns, ready to correct and send again.
export const errorReport = async (actor, name, id) => {
  await find(actor, name, id);
  const list = await db('import_rows').where({ batch_id: id }).whereRaw("(errors <> '[]' OR warnings <> '[]')").orderBy('row_number');
  return toCsv(list.map((r) => ({ row: r.row_number, errors: r.errors.join('; '), warnings: r.warnings.join('; '), ...r.raw })), ['row', 'errors', 'warnings', ...Object.keys(kindOf(name).columns)]);
};
