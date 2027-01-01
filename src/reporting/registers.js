// Lists behind the figures, and the registers regulators ask for. Most name people, so each needs the right that opens those records
// in the module they come from, and shows only the records that right covers.
import db from '../config/db.js';
import { audit } from '../services/audit.service.js';
import { has, scopeQuery } from '../services/access.service.js';
import { fullNameSql, view } from '../finance/common.js';
import * as finance from '../finance/reports.js';
import { workload } from '../services/teachingStaff.service.js';
import HttpError from '../utils/httpError.js';
import { DATASETS } from './datasets.js';
import { period } from './engine.js';

const LIMIT = 20_000;
const SCOPE = { campusId: 'd.campus_id', departmentId: 'd.department_id', programmeId: 'd.programme_id', cohortId: 'd.cohort_id' };
const text = (label, key, width = 3) => ({ label, key, width });
const number = (label, key) => ({ label, key, width: 2, type: 'number' });
const money = (label, key) => ({ label, key, width: 2, type: 'money' });
const date = (label, key) => ({ label, key, width: 2, type: 'date' });
const yes = (label, key) => ({ label, key, width: 1, type: 'boolean' });
const STUDENT = [text('Student number', 'studentNumber', 2), text('Name', 'name')];
const PLACE = [text('Programme', 'programme'), text('Campus', 'campus', 2)];
const PEOPLE = `JOIN students st ON st.id = d.person JOIN persons p ON p.id = st.person_id LEFT JOIN programmes g ON g.id = d.programme_id LEFT JOIN campuses m ON m.id = d.campus_id`;
const WHO = `st.student_number, ${fullNameSql()} AS name, g.name AS programme, m.name AS campus`;

// source: a query with the scope columns. select and joins: what to show. on: the date column the period applies to.
const registers = {
  enrolment_register: {
    title: 'Enrolment register', permission: 'students.read', people: true, on: 'started_on', orderBy: 'st.student_number',
    source: 'SELECT e.*, e.student_id AS person, pr.department_id FROM enrolments e JOIN programmes pr ON pr.id = e.programme_id',
    joins: `${PEOPLE} LEFT JOIN intakes n ON n.id = d.intake_id`, select: `${WHO}, p.gender, p.nationality, n.name AS intake, d.delivery_mode, d.admission_route, d.started_on, d.ended_on, d.status`,
    columns: [...STUDENT, text('Gender', 'gender', 1), text('Nationality', 'nationality', 2), ...PLACE, text('Intake', 'intake', 2), text('Delivery', 'deliveryMode', 2), date('Started', 'startedOn'), date('Ended', 'endedOn'), text('Status', 'status', 2)],
  },
  graduation_register: {
    title: 'Graduation register', permission: 'students.read', people: true, on: 'ended_on', orderBy: 'st.student_number',
    source: "SELECT e.*, e.student_id AS person, pr.department_id FROM enrolments e JOIN programmes pr ON pr.id = e.programme_id WHERE e.status IN ('completed','graduated','alumni')",
    joins: `${PEOPLE} LEFT JOIN LATERAL (SELECT a.serial, a.issued_at, a.content->>'classification' AS classification FROM academic_documents a WHERE a.enrolment_id = d.id AND a.kind = 'certificate' AND a.revoked_at IS NULL ORDER BY a.issued_at DESC LIMIT 1) c ON true`,
    select: `${WHO}, g.award_level, d.started_on, d.ended_on, d.status, c.serial AS certificate_serial, c.issued_at::date AS certificate_issued_on, c.classification`,
    columns: [...STUDENT, ...PLACE, text('Award', 'awardLevel', 2), text('Classification', 'classification', 2), date('Started', 'startedOn'), date('Completed', 'endedOn'), text('Certificate', 'certificateSerial', 2), date('Issued', 'certificateIssuedOn')],
  },
  graduation_eligibility: {
    title: 'Graduation eligibility', permission: 'boards.read', people: true, orderBy: 'd.eligible DESC, st.student_number', set: 'eligibility',
    joins: PEOPLE, select: `${WHO}, d.eligible, d.core_courses, d.core_left, d.practical_left, d.withheld, d.open_cases`,
    columns: [...STUDENT, ...PLACE, yes('Ready', 'eligible'), number('Core courses', 'coreCourses'), number('Core left', 'coreLeft'), number('Practicals left', 'practicalLeft'), number('Results on hold', 'withheld'), number('Open cases', 'openCases')],
  },
  at_risk_students: {
    title: 'Students at risk', permission: 'teaching.read', people: true, orderBy: 'st.student_number', set: 'learners', where: 'd.at_risk',
    joins: `${PEOPLE} JOIN subjects s ON s.id = d.subject_id`, select: `${WHO}, s.name AS subject, d.attendance, d.average, d.overdue, d.last_active, d.low_attendance, d.low_average, d.behind, d.inactive`,
    columns: [...STUDENT, ...PLACE, text('Subject', 'subject'), number('Attendance %', 'attendance'), number('Average %', 'average'), number('Overdue work', 'overdue'), date('Last active', 'lastActive'), yes('Low attendance', 'lowAttendance'), yes('Low average', 'lowAverage'), yes('Behind', 'behind'), yes('Inactive', 'inactive')],
  },
  applications_incomplete: {
    title: 'Applications with missing documents', permission: 'applications.read', people: true, on: 'on_date', orderBy: 'a.submitted_at', set: 'applications', where: "NOT d.documents_complete AND d.status NOT IN ('rejected','withdrawn','registered')",
    joins: 'JOIN applications a ON a.id = d.id JOIN persons p ON p.id = d.person LEFT JOIN programmes g ON g.id = d.programme_id LEFT JOIN campuses m ON m.id = d.campus_id',
    select: `a.reference, ${fullNameSql()} AS name, p.email, p.phone, g.name AS programme, m.name AS campus, d.status, d.on_date AS submitted_on`,
    columns: [text('Reference', 'reference', 2), text('Name', 'name'), text('Email', 'email'), text('Phone', 'phone', 2), ...PLACE, text('Status', 'status', 2), date('Submitted', 'submittedOn')],
  },
  placement_register: {
    title: 'Placement register', permission: 'placements.read', people: true, on: 'on_date', orderBy: 'x.starts_on, st.student_number', set: 'placements',
    joins: `${PEOPLE} JOIN placements x ON x.id = d.id JOIN employers w ON w.id = x.employer_id`, select: `${WHO}, w.name AS employer, x.role, x.starts_on, x.ends_on, x.hours_expected, d.hours, d.employer_rating, d.status`,
    columns: [...STUDENT, ...PLACE, text('Employer', 'employer'), text('Role', 'role'), date('Starts', 'startsOn'), date('Ends', 'endsOn'), number('Hours expected', 'hoursExpected'), number('Hours approved', 'hours'), number('Employer rating', 'employerRating'), text('Status', 'status', 2)],
  },
  programme_approvals: {
    title: 'Programmes and curricula', permission: 'quality.read', orderBy: 'g.name, v.version DESC',
    source: 'SELECT pr.id, pr.id AS programme_id, pr.department_id, NULL::uuid AS campus_id, NULL::uuid AS cohort_id FROM programmes pr',
    joins: `JOIN programmes g ON g.id = d.id LEFT JOIN departments t ON t.id = g.department_id LEFT JOIN curriculum_versions v ON v.programme_id = g.id
      LEFT JOIN LATERAL (SELECT r.decided_at, (SELECT ${fullNameSql('z')} FROM users u JOIN persons z ON z.id = u.person_id WHERE u.id = r.decided_by) AS decided_by FROM approval_requests r WHERE r.entity_id = v.id AND r.status = 'approved' ORDER BY r.decided_at DESC LIMIT 1) r ON true`,
    select: 'g.code, g.name AS programme, g.award_level, t.name AS department, g.status, v.version, v.status AS curriculum_status, v.effective_from, v.review_on, r.decided_at AS approved_at, r.decided_by AS approved_by',
    columns: [text('Code', 'code', 2), text('Programme', 'programme'), text('Award', 'awardLevel', 2), text('Department', 'department'), text('Status', 'status', 2), number('Curriculum', 'version'), text('Curriculum status', 'curriculumStatus', 2), date('In force from', 'effectiveFrom'), date('Review', 'reviewOn'), date('Approved', 'approvedAt'), text('Approved by', 'approvedBy')],
  },
  moderation_record: {
    title: 'Moderation record', permission: 'exams.read', on: 'submitted_on', orderBy: 'd.submitted_at',
    source: `SELECT k.*, k.submitted_at::date AS submitted_on, coalesce(o.campus_id, i.campus_id) AS campus_id, pr.department_id, i.programme_id, co.id AS cohort_id, s.name AS subject, c.name AS class
      FROM gradebooks k JOIN subjects s ON s.id = k.subject_id JOIN class_groups c ON c.id = k.class_id LEFT JOIN course_offerings o ON o.id = s.offering_id LEFT JOIN cohorts co ON co.id = coalesce(o.cohort_id, c.cohort_id)
      LEFT JOIN intakes i ON i.id = co.intake_id LEFT JOIN programmes pr ON pr.id = i.programme_id WHERE k.submitted_at IS NOT NULL`,
    joins: ['submitted', 'moderated', 'approved'].map((w) => `LEFT JOIN users u_${w} ON u_${w}.id = d.${w}_by LEFT JOIN persons p_${w} ON p_${w}.id = u_${w}.person_id`).join(' ') + ' LEFT JOIN academic_terms t ON t.id = d.term_id LEFT JOIN programmes g ON g.id = d.programme_id',
    select: `g.name AS programme, d.class, d.subject, t.name AS term, d.kind, d.status, d.submitted_at, d.moderated_at, d.approved_at, d.released_at, ${['submitted', 'moderated', 'approved'].map((w) => `${fullNameSql(`p_${w}`)} AS ${w}_by`).join(', ')},
      (SELECT string_agg(e.note, '; ' ORDER BY e.at) FROM gradebook_events e WHERE e.gradebook_id = d.id AND e.note IS NOT NULL) AS notes`,
    columns: [text('Programme', 'programme'), text('Class', 'class', 2), text('Subject', 'subject'), text('Term', 'term', 2), text('Kind', 'kind', 1), text('Status', 'status', 2), date('Submitted', 'submittedAt'), text('By', 'submittedBy', 2), date('Moderated', 'moderatedAt'), text('By', 'moderatedBy', 2), date('Approved', 'approvedAt'), text('By', 'approvedBy', 2), text('Notes', 'notes')],
  },
  quality_actions: {
    title: 'Quality improvement plan', permission: 'quality.read', orderBy: 'x.due_on',
    source: 'SELECT a.id, a.campus_id, a.programme_id, pr.department_id, NULL::uuid AS cohort_id FROM quality_actions a LEFT JOIN programmes pr ON pr.id = a.programme_id',
    joins: 'JOIN quality_actions x ON x.id = d.id JOIN users u ON u.id = x.owner_id JOIN persons p ON p.id = u.person_id LEFT JOIN quality_reviews w ON w.id = x.review_id',
    select: `x.reference, w.title AS review, x.finding, x.action, x.risk, ${fullNameSql()} AS owner, x.due_on, x.status, x.closed_at, (x.status <> 'closed' AND x.due_on < current_date) AS overdue`,
    columns: [text('Reference', 'reference', 2), text('Review', 'review'), text('Finding', 'finding', 5), text('Action', 'action', 5), text('Risk', 'risk', 1), text('Owner', 'owner'), date('Due', 'dueOn'), text('Status', 'status', 2), yes('Overdue', 'overdue'), date('Closed', 'closedAt')],
  },
};
const wrap = (title, fn, columns, extra = {}) => ({ title, permission: 'ledger.read', run: fn, columns, ...extra });
const AGED = [money('Not due', 'notDue'), money('1 to 30 days', 'days1to30'), money('31 to 60 days', 'days31to60'), money('61 to 90 days', 'days61to90'), money('Over 90 days', 'over90'), money('Total', 'total')];
Object.assign(registers, {
  lecturer_workload: {
    title: 'Lecturer workload', permission: 'teaching.read', people: true, run: async (f, actor) => (await workload(actor, period(f))).lecturers,
    columns: [text('Lecturer', 'name'), number('Timetabled hours', 'timetabledHours'), number('Taught hours', 'taughtHours'), number('Sessions', 'sessions'), number('Held', 'held'), number('Cancelled', 'cancelled'), number('Not made up', 'notMadeUp'), number('Registers missing', 'registersMissing')],
    needsActor: true,
  },
  receivables: wrap('Money owed by students', async (f) => (await finance.receivablesAgeing(f)).rows, [text('Student number', 'studentNumber', 2), text('Name', 'name'), ...AGED], { people: true }),
  payables: wrap('Money owed to suppliers and staff', async (f) => (await finance.payablesAgeing(f)).rows, [text('Payee', 'payee'), ...AGED]),
  trial_balance: wrap('Trial balance', async (f) => (await finance.trialBalance(f)).rows, [text('Code', 'code', 1), text('Account', 'name'), text('Type', 'type', 2), money('Debit', 'debit'), money('Credit', 'credit')]),
  income_expenditure: wrap('Income and expenditure', async (f) => (await finance.incomeExpenditure(period(f))).rows, [text('Code', 'code', 1), text('Account', 'name'), text('Type', 'type', 2), money('Amount', 'amount')]),
});
export const REGISTERS = registers;

const FILTER = { campusId: 'campus_id', programmeId: 'programme_id', departmentId: 'department_id', cohortId: 'cohort_id' };
// actor null is the system, for an approved regulatory report.
export const readRegister = async (actor, name, f) => {
  const r = Object.hasOwn(registers, name) ? registers[name] : null;
  if (!r) throw new HttpError(404, 'Register not found');
  if (actor && !has(actor, r.permission)) throw new HttpError(403, 'Access denied');
  let rows;
  if (r.run) {
    // These come from reports that cover the whole College, so they need a role with no limit.
    if (r.permission === 'ledger.read' && actor && !actor.grants.some((g) => g.permissions.includes(r.permission) && !g.campus_id && !g.department_id && !g.programme_id && !g.cohort_id)) throw new HttpError(403, 'Access denied');
    rows = await r.run(f, actor);
  } else {
    const set = r.set && DATASETS[r.set];
    const range = period(f);
    const bindings = set?.prepare ? await set.prepare(range, db) : {};
    const q = db.from(db.raw(`(${set ? set.sql : r.source}) as d`, bindings)).joinRaw(r.joins).select(db.raw(r.select)).orderByRaw(r.orderBy).limit(LIMIT + 1);
    if (r.where) q.whereRaw(r.where);
    if (r.on) q.whereBetween(`d.${r.on}`, [range.from, range.to]);
    for (const [k, col] of Object.entries(FILTER)) if (f[k]) q.where(`d.${col}`, f[k]);
    if (actor) scopeQuery(q, actor, r.permission, SCOPE);
    rows = await q;
    // A list that is cut short without saying so would be wrong in a regulator's hands.
    if (rows.length > LIMIT) throw new HttpError(400, `This register has more than ${LIMIT} rows. Choose a shorter period, a campus or a programme`);
  }
  const keys = r.columns.map((c) => c.key);
  return { name, title: r.title, ...(r.on || r.run ? period(f) : { asOf: new Date() }), aboutPeople: Boolean(r.people), columns: r.columns.map(({ label, key, type = 'text' }) => ({ label, key, type })), rows: rows.map((x) => { const v = view(x); return Object.fromEntries(keys.map((k) => [k, v[k] ?? null])); }), generatedAt: new Date() };
};
export const registerList = (actor) => Object.entries(registers).filter(([, r]) => has(actor, r.permission))
  .map(([name, r]) => ({ name, title: r.title, aboutPeople: Boolean(r.people), columns: r.columns.map((c) => c.label) }));
// Opening a list of named people leaves a trace.
export const openRegister = async (actor, name, f) => {
  const result = await readRegister(actor, name, f);
  if (result.aboutPeople) await audit(db, actor, 'register.viewed', 'register', name, { after: { filters: f, rows: result.rows.length } });
  return result;
};
