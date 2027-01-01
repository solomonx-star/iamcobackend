// Works out KPIs. Filters, role limits and grouping are applied here, once, for all of them.
import db from '../config/db.js';
import { addDays, today } from '../finance/common.js';
import { has, scopeQuery } from '../services/access.service.js';
import { getSetting } from '../services/settings.service.js';
import HttpError from '../utils/httpError.js';
import { DATASETS } from './datasets.js';
import { AREAS, KPIS } from './kpis.js';

const SCOPES = [['campus_id', 'campusId'], ['department_id', 'departmentId'], ['programme_id', 'programmeId'], ['cohort_id', 'cohortId']];
export const FILTERS = ['campusId', 'departmentId', 'programmeId', 'intakeId', 'cohortId', 'deliveryMode', 'paymentMethod', 'status'];
const NAMES = { campusId: 'campuses', departmentId: 'departments', programmeId: 'programmes', intakeId: 'intakes', cohortId: 'cohorts' };
export const GROUPS = { campus: 'campusId', department: 'departmentId', programme: 'programmeId', intake: 'intakeId', cohort: 'cohortId', deliveryMode: 'deliveryMode', paymentMethod: 'paymentMethod', status: 'status', source: 'source', campaign: 'campaign', month: 'month' };
const HIDDEN = {
  filter_not_supported: 'This figure cannot be split by one of the chosen filters',
  outside_your_role: 'Your role is limited to an area this figure cannot be narrowed to',
  too_few_people: 'Too few people to show without revealing who they are',
  no_data: 'Nothing to measure yet',
  module_not_installed: 'The module that holds this information is not installed',
};
const hidden = (why, extra = {}) => ({ value: null, unavailable: why, message: HIDDEN[why], ...extra });

export const period = (f) => {
  const to = f.to ?? today();
  const from = f.from ?? `${to.slice(0, 4)}-01-01`;
  if (from > to) throw new HttpError(400, 'from must be before to');
  return { from, to };
};

const installed = async (view) => (await db.raw('SELECT to_regclass(?) IS NOT NULL AS ok', [view])).rows[0].ok;
// actor null is the system itself, for extracts a second person has approved.
const scoped = (actor, area, dims) => !actor || actor.grants.some((g) => g.permissions.includes(`dashboards.${area}`) && SCOPES.every(([col, key]) => !g[col] || dims[key]));

// One query per record set, however many KPIs read it.
const readSet = async (name, kpis, f, { actor, groupBy }) => {
  const set = DATASETS[name];
  const { area } = kpis[0];
  const all = (why, extra) => kpis.map((k) => [k.code, { groups: null, ...hidden(why, extra) }]);
  if (set.needs && !(await installed(set.needs))) return all('module_not_installed');
  const unsupported = FILTERS.filter((x) => f[x] && !set.dims[x]);
  const byMonth = groupBy === 'month';
  if (groupBy && (byMonth ? set.basis !== 'period' : !set.dims[GROUPS[groupBy]])) unsupported.push(`groupBy ${groupBy}`);
  if (unsupported.length) return all('filter_not_supported', { notSupported: unsupported });
  if (!scoped(actor, area, set.dims)) return all('outside_your_role');

  const range = period(f);
  const bindings = { ...range, ...(set.prepare ? await set.prepare(range, db) : {}) };
  // Only the values the query names. In the SQL a cast value is written (:name)::type, because Knex reads :name: as a column.
  const used = Object.fromEntries(Object.entries(bindings).filter(([k]) => new RegExp(`(^|[^:]):${k}\\b`).test(set.sql)));
  const q = db.from(db.raw(`(${set.sql}) as d`, used));
  if (set.basis === 'period') q.whereBetween('d.on_date', [range.from, range.to]);
  for (const x of FILTERS) if (f[x]) q.where(`d.${set.dims[x]}`, f[x]);
  if (actor) scopeQuery(q, actor, `dashboards.${area}`, Object.fromEntries(SCOPES.filter(([, key]) => set.dims[key]).map(([, key]) => [key, `d.${set.dims[key]}`])));
  kpis.forEach((k, i) => {
    q.select(db.raw(k.value ? `(${k.value})::numeric AS v${i}` : `(${k.num})::numeric AS n${i}, (${k.den})::numeric AS d${i}`));
    if (k.people) q.select(db.raw(`count(DISTINCT d.person) AS p${i}`));
  });
  const column = groupBy && (byMonth ? "to_char(d.on_date, 'YYYY-MM')" : `d.${set.dims[GROUPS[groupBy]]}`);
  if (column) q.select(db.raw(`${column} AS grp`)).groupByRaw(column).orderByRaw('1 NULLS LAST').limit(1000);
  const [rows, least, asOf] = await Promise.all([q, getSetting('reporting.minimum_group'), set.fresh ? db.raw(set.fresh).then((r) => Object.values(r.rows[0])[0]) : null]);

  const figure = (k, i, row) => {
    if (k.people && row[`p${i}`] > 0 && row[`p${i}`] < least) return hidden('too_few_people');
    if (k.value) return { value: row[`v${i}`] };
    const [numerator, denominator] = [row[`n${i}`], row[`d${i}`]];
    if (!denominator) return hidden('no_data');
    const scale = k.unit === 'percent' ? 100 : 1;
    return { value: Math.round((numerator / denominator) * scale * (k.unit === 'rating' ? 100 : 10)) / (k.unit === 'rating' ? 100 : 10), numerator: Math.round(numerator * 100) / 100, denominator };
  };
  const table = NAMES[GROUPS[groupBy]];
  const names = table ? new Map((await db(table).whereIn('id', rows.map((r) => r.grp).filter(Boolean)).select('id', 'name')).map((r) => [r.id, r.name])) : null;
  const split = (k, i) => {
    const groups = rows.map((r) => ({ key: r.grp, label: names ? names.get(r.grp) ?? 'Not stated' : r.grp ?? 'Not stated', ...figure(k, i, r) }));
    // One hidden group could be worked out from the total, so the next smallest is hidden with it.
    if (k.people && groups.filter((g) => g.unavailable === 'too_few_people').length === 1) {
      const next = rows.map((r, at) => [r[`p${i}`], at]).filter(([, at]) => !groups[at].unavailable).sort((a, b) => a[0] - b[0])[0]?.[1];
      if (next !== undefined) groups[next] = { key: groups[next].key, label: groups[next].label, ...hidden('too_few_people') };
    }
    return groups.sort((a, b) => a.label.localeCompare(b.label));
  };
  return kpis.map((k, i) => [k.code, { dataAsOf: asOf, ...(groupBy ? { groups: split(k, i) } : figure(k, i, rows[0])) }]);
};

const TIME = { period: 'period', period_total: 'period', now: 'now', end: 'end_of_period' };
export const describe = (k) => {
  const set = DATASETS[k.dataset];
  return {
    code: k.code, area: k.area, name: k.name, unit: k.unit, formula: k.formula, time: TIME[set.basis], sources: set.sources, filters: FILTERS.filter((x) => set.dims[x]),
    groupBy: Object.keys(GROUPS).filter((g) => (g === 'month' ? set.basis === 'period' : set.dims[GROUPS[g]])), aboutPeople: Boolean(k.people),
  };
};
export const measure = async (codes, f, { actor = null, groupBy } = {}) => {
  if (groupBy && !GROUPS[groupBy]) throw new HttpError(400, `groupBy must be one of: ${Object.keys(GROUPS).join(', ')}`);
  const sets = codes.reduce((m, c) => { const key = `${KPIS[c].area}/${KPIS[c].dataset}`; return m.set(key, [...(m.get(key) ?? []), c]); }, new Map());
  const found = new Map();
  for (const list of sets.values()) for (const [code, r] of await readSet(KPIS[list[0]].dataset, list.map((c) => KPIS[c]), f, { actor, groupBy })) found.set(code, r);
  return codes.map((c) => ({ ...describe(KPIS[c]), ...found.get(c) }));
};

const shown = (f) => Object.fromEntries(FILTERS.filter((x) => f[x]).map((x) => [x, f[x]]));
const allowed = (actor, area) => has(actor, `dashboards.${area}`);
export const catalogue = (actor) => Object.entries(AREAS).filter(([a]) => allowed(actor, a)).map(([area, name]) => ({ area, name, kpis: Object.values(KPIS).filter((k) => k.area === area).map(describe) }));
export const dashboard = async (actor, area, f) => {
  if (!AREAS[area]) throw new HttpError(404, 'Dashboard not found');
  if (!allowed(actor, area)) throw new HttpError(403, 'Access denied');
  const codes = Object.values(KPIS).filter((k) => k.area === area).map((k) => k.code);
  const range = period(f);
  const kpis = await measure(codes, f, { actor });
  const result = { area, name: AREAS[area], ...range, filters: shown(f), generatedAt: new Date() };
  if (f.compare !== 'true') return { ...result, kpis };
  // The same number of days just before. Figures for "now" have no earlier value, because history is not stored.
  const days = Math.round((Date.parse(range.to) - Date.parse(range.from)) / 86_400_000) + 1;
  const previous = { from: addDays(range.from, -days), to: addDays(range.from, -1) };
  const before = await measure(codes.filter((c) => DATASETS[KPIS[c].dataset].basis !== 'now'), { ...f, ...previous }, { actor });
  return { ...result, previous, kpis: kpis.map((k) => ({ ...k, previousValue: before.find((b) => b.code === k.code)?.value ?? null })) };
};
export const breakdown = async (actor, code, f) => {
  const k = KPIS[code];
  if (!k) throw new HttpError(404, 'KPI not found');
  if (!allowed(actor, k.area)) throw new HttpError(403, 'Access denied');
  const [figure] = await measure([code], f, { actor });
  const groups = f.groupBy ? (await measure([code], f, { actor, groupBy: f.groupBy }))[0] : null;
  return { ...figure, ...period(f), filters: shown(f), groupBy: f.groupBy ?? null, groups: groups?.groups ?? null, ...(groups?.unavailable ? { groupsUnavailable: groups.unavailable, groupsMessage: groups.message } : {}), generatedAt: new Date() };
};
// Everything the person may see, on one screen.
export const overview = async (actor, f) => ({
  ...period(f), filters: shown(f), generatedAt: new Date(),
  areas: await Promise.all(Object.keys(AREAS).filter((a) => allowed(actor, a)).map(async (a) => { const { area, name, kpis } = await dashboard(actor, a, f); return { area, name, kpis }; })),
});
