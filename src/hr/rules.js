import { body, query } from 'express-validator';
import { SETTING_RULES } from '../controllers/governance.controller.js';
import { bool, check, date, list, oneOf, optDate, optList, optText, optUuid, text, uuid } from '../validators/common.js';

export const num = (f, min, max) => body(f).isFloat({ min, max }).withMessage(`${f} must be a number from ${min} to ${max}`).toFloat();
export const int = (f, min, max) => body(f).isInt({ min, max }).withMessage(`${f} must be a whole number from ${min} to ${max}`).toInt();
export const opt = (rule) => rule.optional({ values: 'null' });
export const money = (f, min = 0.01) => body(f).isFloat({ min, max: 999_999_999_999 }).withMessage(`${f} must be an amount of at least ${min}`).bail()
  .custom((v) => Math.abs(Number(v) * 100 - Math.round(Number(v) * 100)) < 1e-4).withMessage(`${f} can have at most two decimals`).toFloat();
export const given = (rule) => rule.optional();
export const filters = (ids = [], dates = ['from', 'to'], texts = ['status', 'kind', 'search']) => check(
  ...ids.map((n) => query(n).optional().isUUID().withMessage(`Invalid ${n}`)), ...dates.map((n) => query(n).optional().isDate({ format: 'YYYY-MM-DD', strictMode: true }).withMessage(`${n} must be a date (YYYY-MM-DD)`)),
  ...texts.map((n) => query(n).optional().isString().isLength({ max: 100 }).withMessage(`${n} must be text`)), query('year').optional().isInt({ min: 2000, max: 2200 }).withMessage('year must be a year'), query('days').optional().isInt({ min: 0, max: 1000 }).withMessage('days must be a whole number'));

const TYPES = ['full_time', 'part_time', 'adjunct', 'volunteer', 'intern'];
const post = [optText('employeeId', 50), optText('position', 200), optUuid('campusId'), optUuid('departmentId'), optUuid('lineManagerId'), given(oneOf('employmentType', TYPES)), optDate('dateOfJoining')];
export const reason = check(text('reason'));
export const newStaff = check(text('firstName', 100), optText('middleName', 100), text('lastName', 100), body('email').isEmail().withMessage('Valid email required').normalizeEmail({ gmail_remove_dots: false, gmail_remove_subaddress: false }), optText('phone', 30),
  oneOf('portalRole', ['admin', 'lecturer']), ...post);
export const staff = check(...post, body('person').optional().isObject().withMessage('person must be an object'), optDate('person.dateOfBirth'), ...['gender', 'nationality', 'nationalId', 'phone'].map((f) => optText(`person.${f}`, 100)), optText('person.address', 500));
export const move = check(optText('position', 200), optUuid('campusId'), optUuid('departmentId'), optUuid('lineManagerId'), list('keepRoleGrantIds', 50), uuid('keepRoleGrantIds.*'), text('reason'),
  body().custom((b) => ['position', 'campusId', 'departmentId'].some((k) => b?.[k])).withMessage('Give a new position, campusId or departmentId'));
export const contacts = check(list('contacts', 5), text('contacts.*.name', 200), optText('contacts.*.relationship', 100), text('contacts.*.phone', 30), optText('contacts.*.address', 500));
export const background = check(oneOf('kind', ['qualification', 'experience', 'development']), text('title', 300), text('organisation', 300), optText('detail'), optDate('startedOn'), optDate('endedOn'), opt(num('hours', 0.5, 99_999)), optUuid('documentId'));
export const document = check(oneOf('kind', ['identity', 'credential', 'licence', 'work_permit', 'contract', 'medical', 'reference', 'disciplinary', 'other']), text('title', 300), optDate('issuedOn'), optDate('expiresOn'));
export const biography = check(text('biography', 5000));
export const contract = check(oneOf('kind', ['contract', 'engagement_letter']), text('position', 200), oneOf('employmentType', TYPES), date('startsOn'), optDate('endsOn'), oneOf('payBasis', ['monthly', 'hourly', 'fixed_sum', 'unpaid']), opt(money('payAmount')),
  opt(num('weeklyHours', 0.5, 168)), optText('terms', 50_000), text('reason'));
export const endContract = check(date('endedOn'), text('reason'));
export const leaveType = (isNew) => check(isNew ? text('name', 100) : given(text('name', 100)), opt(num('daysPerYear', 0, 366)), ...['isPaid', 'needsDocument', 'needsNotice', 'isActive'].map((f) => given(bool(f))));
export const entitlement = check(uuid('leaveTypeId'), int('year', 2000, 2200), num('days', 0, 366), optText('note'));
export const leave = check(uuid('leaveTypeId'), date('startsOn'), date('endsOn'), opt(oneOf('halfDay', ['morning', 'afternoon'])), optText('reason'), optText('coverNote'));
const tasks = [optList('tasks', 50), text('tasks.*.title', 300), optUuid('tasks.*.assignedTo'), optDate('tasks.*.dueOn')];
export const onboarding = check(...tasks);
export const offboarding = check(date('lastWorkingDay'), text('reason'), given(bool('endAccessNow')), ...tasks);
export const task = check(text('title', 300), optUuid('assignedTo'), optDate('dueOn'));
export const closeTask = check(oneOf('outcome', ['done', 'not_needed']), optText('note'));
export const complete = check(optText('overrideReason'));
export const review = check(uuid('reviewerId'), text('title', 200), date('periodFrom'), date('periodTo'));
export const selfAssessment = check(text('selfAssessment', 20_000), given(bool('submit')));
export const reviewDraft = check(optList('ratings', 30), text('ratings.*.key', 50), int('ratings.*.rating', 1, 5), optText('ratings.*.comment'), optText('strengths', 10_000), optText('improvements', 10_000), optList('goals', 30), text('goals.*.title', 500), optDate('goals.*.dueOn'), given(bool('share')));
export const acknowledge = check(optText('response', 10_000));

const titles = (v) => Array.isArray(v) && v.length <= 50 && v.every((t) => typeof t === 'string' && t.trim() && t.length <= 300);
Object.assign(SETTING_RULES, {
  'leave.working_days': (v) => Array.isArray(v) && v.length > 0 && new Set(v).size === v.length && v.every((d) => Number.isInteger(d) && d >= 1 && d <= 7),
  'leave.minimum_notice_days': (v) => Number.isInteger(v) && v >= 0 && v <= 365,
  'hr.expiry_alert_days': (v) => Array.isArray(v) && v.length <= 10 && v.every((d) => Number.isInteger(d) && d >= 0 && d <= 365),
  'hr.onboarding_tasks': titles,
  'hr.offboarding_tasks': titles,
  'hr.review_criteria': (v) => Array.isArray(v) && v.length > 0 && v.length <= 30 && new Set(v.map((c) => c?.key)).size === v.length && v.every((c) => /^[a-z][a-z0-9_]{0,49}$/.test(c?.key) && typeof c.label === 'string' && c.label.trim()),
});
