import { readFileSync } from 'fs';
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { DATASETS } from '../../src/reporting/datasets.js';
import { FILTERS, GROUPS, measure } from '../../src/reporting/engine.js';
import { KPIS } from '../../src/reporting/kpis.js';
import { readRegister, REGISTERS } from '../../src/reporting/registers.js';
import { standingOf } from '../../src/services/board.service.js';
import { makeClassroom, makeOffering } from './classroom.js';
import { api, at, db, expectOk, makeIntake, makeUser, on, resetDb } from './helpers.js';

let principal; let quality; let hod; let finance; let careers; let c; let enrolments; let elsewhere;
const kpi = (d, code) => d.kpis.find((k) => k.code === code);
const bytes = (q) => q.buffer(true).parse((res, cb) => { const list = []; res.on('data', (x) => list.push(x)); res.on('end', () => cb(null, Buffer.concat(list))); });

beforeAll(async () => {
  await resetDb();
  c = await makeClassroom({ students: 6 });
  [principal, quality, finance, careers] = [await makeUser({ role: 'principal' }), await makeUser({ role: 'quality_officer' }), await makeUser({ role: 'finance_manager' }), await makeUser({ role: 'careers_officer' })];
  hod = await makeUser({ role: 'hod', scope: { programme_id: c.programme.id } });
  elsewhere = await makeIntake();
  const first = await makeOffering(c, c.learners);
  enrolments = first.enrolments;
  const [second] = await db('course_offerings').insert({ course_id: c.courses[1].id, term_id: first.term.id, campus_id: c.campus.id, cohort_id: c.cohort.id }).returning('id');
  await db('subjects').where({ id: c.subjectId }).update({ offering_id: first.offering.id });
  await db('subjects').where({ id: c.secondId }).update({ offering_id: second.id });

  // 6 learners, 2 classes: one learner absent twice, one excused.
  for (const [i, day] of [-3, -2].entries()) {
    const [g] = await db('attendance_registers').insert({ class_id: c.classId, subject_id: c.subjectId, date: on(day), marked_by: c.lecturer.id }).returning('id');
    await db('attendance_records').insert(c.learners.map((l, n) => ({ register_id: g.id, student_id: l.studentId, status: n === 0 ? 'absent' : n === 1 && i === 0 ? 'excused' : 'present' })));
  }
  // Learner 5 has two pieces of work overdue.
  const due = { subject_id: c.subjectId, lecturer_id: c.lecturer.id, due_date: at(-2), total_marks: 10 };
  const work = await db('assignments').insert([{ ...due, title: 'A' }, { ...due, title: 'B' }]).returning('id');
  for (const w of work) await db('submissions').insert(c.learners.slice(0, 5).map((l) => ({ assignment_id: w.id, student_id: l.studentId, submitted_at: at(-3), content: 'Done' })));

  const policy = await db('grading_policies').first('id');
  const result = async (subjectId, rows) => {
    const [g] = await db('gradebooks').insert({ subject_id: subjectId, class_id: c.classId, term_id: first.term.id, policy_id: policy.id, created_by: c.lecturer.id }).returning('id');
    await db('results').insert(rows.map(([n, percent]) => ({ student_id: c.learners[n].studentId, enrolment_id: enrolments[n], subject_id: subjectId, class_id: c.classId, term_id: first.term.id, gradebook_id: g.id, marks_obtained: percent, percent, grade: 'X', passed: percent >= 40, complete: true, entered_by: c.lecturer.id, published_by: principal.id, published_at: at(-1) })));
  };
  await result(c.subjectId, [[0, 30], [1, 50], [2, 60], [3, 70], [4, 90]]);
  await result(c.secondId, [[1, 50], [2, 30]]);
  await db('enrolments').insert({ student_id: c.learners[0].studentId, programme_id: elsewhere.programme.id, intake_id: elsewhere.intake.id, campus_id: elsewhere.campus.id, curriculum_version_id: elsewhere.curriculum.id, delivery_mode: 'online', started_on: on(-5) });
});
afterAll(() => db.destroy());

test('every KPI, filter, grouping and register is valid SQL, and every KPI is documented', async () => {
  const value = (x) => (x.endsWith('Id') ? principal.id : 'x');
  const bad = [];
  const run = async (what, fn) => { try { await fn(); } catch (e) { bad.push(`${what}: ${e.message.slice(-300)}`); } };
  for (const k of Object.values(KPIS)) {
    const set = DATASETS[k.dataset];
    await run(k.code, () => measure([k.code], Object.fromEntries(FILTERS.filter((f) => set.dims[f]).map((f) => [f, value(f)]))));
    for (const g of Object.keys(GROUPS)) await run(`${k.code} by ${g}`, () => measure([k.code], {}, { groupBy: g }));
  }
  for (const [name, r] of Object.entries(REGISTERS)) await run(name, () => readRegister(r.needsActor ? { id: principal.id, grants: [{ permissions: [r.permission] }] } : null, name, {}));
  expect(bad).toEqual([]);
  const docs = readFileSync(new URL('../../docs/KPIS.md', import.meta.url), 'utf8');
  expect(Object.values(KPIS).filter((k) => !docs.includes(`\`${k.code}\``) || !docs.includes(k.formula)).map((k) => k.code)).toEqual([]);
});

describe('figures', () => {
  test('academic figures match the records, and show what they were worked out from', async () => {
    const d = expectOk(await api(principal).get(`/reporting/dashboards/academic?programmeId=${c.programme.id}&from=${on(-30)}&to=${on(0)}`));
    expect(kpi(d, 'academic.active_students').value).toBe(6);
    expect(kpi(d, 'academic.attendance_rate')).toMatchObject({ value: 81.8, numerator: 9, denominator: 11 }); // 12 entries, 1 excused, 2 absent
    expect(kpi(d, 'academic.pass_rate')).toMatchObject({ value: 71.4, numerator: 5, denominator: 7 });
    expect(kpi(d, 'academic.average_mark').value).toBe(54.3);
    expect(kpi(d, 'academic.completion_rate')).toMatchObject({ value: null, unavailable: 'no_data' });
    expect(kpi(d, 'academic.pass_rate').formula).toContain('÷');
    expect(d.generatedAt).toBeTruthy();
  });
  test('students at risk are the same ones their lecturer sees', async () => {
    const own = expectOk(await api(c.lecturer).get(`/learning/subjects/${c.subjectId}/progress?atRisk=true`)).students.map((s) => s.student._id).sort();
    const { rows } = await readRegister(null, 'at_risk_students', {});
    const numbers = await db('students').whereIn('id', own).pluck('student_number');
    expect(own.length).toBeGreaterThan(1);
    expect(rows.filter((r) => r.subject === 'Accounting').map((r) => r.studentNumber).sort()).toEqual(numbers.sort());
  });
  test('graduation eligibility follows the same core-course rule as the board', async () => {
    const { rows } = await readRegister(null, 'graduation_eligibility', { programmeId: c.programme.id });
    const list = await db('enrolments as e').join('students as s', 's.id', 'e.student_id').whereIn('e.id', enrolments).select('e.*', 's.student_number');
    for (const e of list) {
      const s = await standingOf(db, e);
      expect(rows.find((r) => r.studentNumber === e.student_number)).toMatchObject({ eligible: s.curriculumDone, coreLeft: s.coreLeft });
    }
    expect(rows.filter((r) => r.eligible)).toHaveLength(1);
  });
  test('finance figures agree with the finance module', async () => {
    const invoice = expectOk(await api(finance).post('/finance/invoices', { studentId: c.learners[0].studentId, lines: [{ label: 'Resit', feeType: 'exam', amount: 150.1 }] }));
    expect(invoice).toBeTruthy();
    const mine = expectOk(await api(finance).get('/reporting/dashboards/finance'));
    const theirs = expectOk(await api(finance).get('/finance/reports/dashboard'));
    expect([kpi(mine, 'finance.billed').value, kpi(mine, 'finance.outstanding').value]).toEqual([theirs.billed, theirs.outstanding]);
    const books = expectOk(await api(finance).get('/finance/reports/income-expenditure'));
    expect(kpi(mine, 'finance.income').value).toBe(books.totals.income);
  });
});

test('staff who left and assets that are gone are not counted', async () => {
  const get = async (code) => expectOk(await api(principal).get(`/reporting/kpis/${code}`)).value;
  const people = [await makeUser({ portalRole: 'lecturer' }), await makeUser({ portalRole: 'lecturer' })];
  const [staff, assets] = [await get('operations.staff'), await get('operations.assets')];
  for (const [i, status] of ['leaving', 'left'].entries()) await db('staff_profiles').where({ user_id: people[i].id }).update({ employment_status: status, left_on: status === 'left' ? on(0) : null });
  await db('assets').insert(['in_use', 'lost'].map((status, i) => ({ asset_tag: `A-${i}`, name: 'Laptop', category: 'computer', campus_id: c.campus.id, status })));
  expect([await get('operations.staff') - staff, await get('operations.assets') - assets]).toEqual([-1, 1]);
});

describe('who sees what', () => {
  test('a role sees only its dashboards, and a limited role only its programme', async () => {
    expect((await api(careers).get('/reporting/dashboards/finance')).status).toBe(403);
    expect((await api(c.learners[0]).get('/reporting/overview')).status).toBe(403);
    expect(expectOk(await api(careers).get('/reporting/catalogue')).map((a) => a.area)).toEqual(['careers']);
    const all = expectOk(await api(principal).get('/reporting/kpis/academic.active_students?groupBy=programme'));
    expect(all.groups.map((g) => g.value).sort()).toEqual([1, 6]);
    expect(expectOk(await api(hod).get('/reporting/kpis/academic.active_students?groupBy=programme')).groups).toMatchObject([{ key: c.programme.id, value: 6 }]);
    expect(expectOk(await api(hod).get(`/reporting/kpis/academic.active_students?programmeId=${elsewhere.programme.id}`)).value).toBe(0);
    // Room use has no programme, so a role limited to one cannot see it at all.
    expect(kpi(expectOk(await api(hod).get('/reporting/dashboards/operations')), 'operations.room_use')).toMatchObject({ value: null, unavailable: 'outside_your_role' });
  });
  test('averages about very few people are hidden, and unsupported filters say so', async () => {
    await db('settings').where({ key: 'reporting.minimum_group' }).update({ value: JSON.stringify(7) });
    expect(expectOk(await api(principal).get(`/reporting/kpis/academic.pass_rate?from=${on(-30)}&groupBy=programme`))).toMatchObject({ value: null, unavailable: 'too_few_people', groups: [{ value: null, unavailable: 'too_few_people' }] });
    await db('settings').where({ key: 'reporting.minimum_group' }).update({ value: JSON.stringify(5) });
    expect(expectOk(await api(principal).get(`/reporting/kpis/finance.cash_position?campusId=${c.campus.id}`))).toMatchObject({ value: null, unavailable: 'filter_not_supported', notSupported: ['campusId'] });
    expect((await api(principal).get('/reporting/kpis/academic.pass_rate?groupBy=nothing')).status).toBe(400);
    expect((await api(principal).get('/reporting/kpis/academic.pass_rate?from=2026-02-01&to=2026-01-01')).status).toBe(400);
  });
  test('named lists need the right to those records and leave a trace', async () => {
    expect((await api(quality).get('/reporting/registers/enrolment_register')).status).toBe(403);
    expect((await api(principal).get('/reporting/registers/constructor')).status).toBe(404);
    const range = `from=${on(-30)}&to=${on(0)}`;
    expect(expectOk(await api(principal).get(`/reporting/registers/enrolment_register?${range}`)).rows).toHaveLength(7);
    expect(expectOk(await api(hod).get(`/reporting/registers/enrolment_register?${range}`)).rows).toHaveLength(6);
    expect(await db('audit_events').where({ action: 'register.viewed', actor_id: hod.id })).toHaveLength(1);
  });
});

test('exports open as CSV, Excel and PDF, without live formulas, for those who may export', async () => {
  await db('persons').where({ id: c.learners[0].personId }).update({ first_name: '=HYPERLINK("x")' });
  const path = (f) => `/reporting/registers/enrolment_register?from=${on(-30)}&to=${on(0)}&format=${f}`;
  const csv = await api(principal).get(path('csv'));
  expect(csv.headers['content-type']).toContain('text/csv');
  expect(csv.text).toContain("'=HYPERLINK");
  const xlsx = await bytes(api(principal).get(path('xlsx')));
  expect(xlsx.body.subarray(0, 2).toString()).toBe('PK');
  for (const p of [path('pdf'), '/reporting/overview?format=pdf', '/reporting/kpis/academic.active_students?groupBy=programme&format=pdf']) expect((await bytes(api(principal).get(p))).body.subarray(0, 5).toString()).toBe('%PDF-');
  const officer = await makeUser({ role: 'admissions_officer' });
  expect((await api(officer).get('/reporting/dashboards/admissions?format=csv')).status).toBe(403);
  expect(await db('audit_events').where({ action: 'report.exported' })).toHaveLength(5);
});

test('a financial hold stops only the services it names', async () => {
  const [approval] = await db('approval_requests').insert({ kind: 'student.financial_hold', entity_type: 'student', entity_id: c.learners[2].studentId, reason: 'Debt', requested_by: finance.id }).returning('id');
  await db('financial_holds').insert({ student_id: c.learners[2].studentId, services: ['transcript'], reason: 'Debt', approval_id: approval.id });
  const issue = (n) => api(c.registrar).post('/academics/documents/transcripts', { enrolmentId: enrolments[n] });
  expect((await issue(2)).body.message).toMatch(/financial hold/);
  expect((await issue(3)).body.message).not.toMatch(/financial hold/);
  const register = async () => (await api(c.registrar).post(`/students/enrolments/${enrolments[2]}/courses`, { offeringId: (await db('course_offerings').first('id')).id })).body.message;
  expect(await register()).not.toMatch(/financial hold/);
  await db('financial_holds').update({ services: ['transcript', 'registration'] });
  expect(await register()).toMatch(/financial hold/);
});
