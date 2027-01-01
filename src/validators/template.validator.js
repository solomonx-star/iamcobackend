// Rules for the template's own modules: teaching, fees, payroll and themes.
import { body, param, query } from 'express-validator';
import { COLOURS } from '../controllers/theme.controller.js';
import { bool, check, date, dateTime, list, oneOf, optDate, optDateTime, optList, optText, optUuid, text, uuid } from './common.js';

const number = (f, { min = 0, max = 999_999_999_999 } = {}) => body(f).isFloat({ min, max }).withMessage(`${f} must be a number from ${min}`).toFloat();
const optNumber = (f, range) => number(f, range).optional({ values: 'null' });
const email = body('email').isEmail().withMessage('Valid email required').normalizeEmail({ gmail_remove_dots: false });
// Blocks javascript: and data: links, which would run on the page of whoever opens them.
const optLink = (f) => body(f).optional({ values: 'falsy' }).isString().matches(/^(https?:\/\/|\/)/).isLength({ max: 2000 }).withMessage(`${f} must be a web address`);
const queryIds = (...names) => names.map((n) => query(n).optional().isUUID().withMessage(`Invalid ${n}`));
const queryDates = (...names) => names.map((n) => query(n).optional().isDate({ format: 'YYYY-MM-DD', strictMode: true }).withMessage(`${n} must be a date (YYYY-MM-DD)`));

export const studentRules = check(text('fullName', 200), email, optUuid('classId'), body('studentProfile').optional({ values: 'null' }).isObject(),
  ...['registrationNumber', 'gender', 'mobileNumber', 'phone', 'address', 'bloodGroup', 'religion', 'orphanStatus', 'previousSchool', 'familyType', 'medicalInfo']
    .map((f) => optText(`studentProfile.${f}`)),
  ...['dateOfAdmission', 'admissionDate', 'dateOfBirth'].map((f) => optDate(`studentProfile.${f}`)),
  body('studentProfile.guardian').optional({ values: 'null' }).isObject());
const lecturerFields = (prefix) => [
  ...['employeeId', 'department', 'position', 'gender', 'maritalStatus', 'bloodGroup', 'phoneNumber', 'address'].map((f) => optText(prefix + f, 500)),
  ...['dateOfJoining', 'dateOfBirth'].map((f) => optDate(prefix + f))];
export const lecturerRules = check(text('fullName', 200), email, body('lecturerProfile').optional({ values: 'null' }).isObject(), ...lecturerFields('lecturerProfile.'));
export const lecturerUpdateRules = check(body('lecturerProfile').optional().isObject(), ...lecturerFields('lecturerProfile.'), ...lecturerFields(''));

export const classRules = check(text('name', 200), uuid('lecturerId'), optUuid('cohortId'));
export const classUpdateRules = check(body('name').optional().isString().trim().notEmpty().withMessage('name cannot be empty'), body('lecturerId').optional().isUUID().withMessage('lecturerId must be a valid id'));
export const classLecturerRules = check(uuid('classId'), uuid('lecturerId'));
export const classStudentRules = check(uuid('classId'), uuid('studentId'));
export const subjectRules = check(text('name', 200), uuid('classId'), optUuid('lecturerId'), optText('code', 50), optNumber('totalMarks', { min: 1, max: 1000 }));
export const subjectLecturerRules = check(uuid('subjectId'), uuid('lecturerId'));

export const attendanceRules = check(optUuid('classId'), optUuid('subjectId'), optUuid('sessionId'), body('date').if(body('sessionId').not().exists({ values: 'null' })).isDate({ format: 'YYYY-MM-DD', strictMode: true }).withMessage('date must be a date (YYYY-MM-DD)'), list('records'), body('records').notEmpty().withMessage('records cannot be empty'),
  uuid('records.*.studentId'), oneOf('records.*.status', ['present', 'absent', 'late', 'excused', 'online']));
export const correctionRules = check(uuid('studentId'), oneOf('status', ['present', 'absent', 'late', 'excused', 'online']), text('reason'));
export const classQuery = check(...queryIds('classId', 'subjectId', 'termId'), ...queryDates('date', 'from', 'to'));
export const reportQuery = check(query('classId').isUUID().withMessage('classId is required'), ...queryDates('from', 'to'));
export const staffAttendanceRules = check(date('date'), list('records'), body('records').notEmpty().withMessage('records cannot be empty'),
  uuid('records.*.lecturerId'), oneOf('records.*.status', ['present', 'absent', 'leave']));
export const staffAttendanceQuery = check(query('lecturerId').isUUID().withMessage('lecturerId is required'), ...queryDates('from', 'to'));

const assignmentExtras = [optLink('attachmentUrl'), optText('attachmentName', 300), optUuid('moduleId'), optUuid('fileId'), optDateTime('opensAt'), optDateTime('acceptsUntil'),
  number('latePenaltyPerDay', { max: 100 }).optional(), number('latePenaltyMax', { max: 100 }).optional(), body('maxSubmissions').optional({ values: 'null' }).isInt({ min: 1, max: 50 }).withMessage('maxSubmissions must be from 1 to 50').toInt(),
  ...['isGroupWork', 'needsOriginality', 'holdMarks'].map((f) => bool(f).optional()), body('rubric').optional({ values: 'null' }).isArray({ min: 1, max: 30 }).withMessage('rubric must be a list of 1 to 30 lines'),
  text('rubric.*.key', 50), text('rubric.*.title', 300), optText('rubric.*.description', 2000), number('rubric.*.marks', { min: 0.01, max: 1000 })];
export const assignmentRules = check(text('title', 300), optText('description', 20000), uuid('subjectId'), dateTime('dueDate'), optNumber('totalMarks', { min: 1, max: 1000 }),
  ...assignmentExtras);
export const assignmentUpdateRules = check(text('title', 300).optional(), optText('description', 20000), dateTime('dueDate').optional(), number('totalMarks', { min: 1, max: 1000 }).optional(), ...assignmentExtras);
const handIn = [optLink('fileUrl'), optUuid('fileId'), optText('content', 50000), optUuid('clientRef'), bool('originalityAccepted').optional()];
export const submissionRules = check(uuid('assignmentId'), ...handIn);
export const resubmitRules = check(...handIn);
export const gradeRules = check(optNumber('score', { max: 1000 }), optText('feedback', 5000), optList('rubricScores', 30), text('rubricScores.*.key', 50), number('rubricScores.*.marks', { max: 1000 }),
  optText('rubricScores.*.comment', 2000), bool('waivePenalty').optional(), bool('onlyThisStudent').optional());

export const marksRules = check(uuid('studentId'), uuid('subjectId'), optUuid('classId'), optUuid('termId'), number('marksObtained', { max: 1000 }));
export const publishRules = check(uuid('classId'), optUuid('termId'));
export const publishQuery = check(query('classId').isUUID().withMessage('classId is required'), ...queryIds('termId'));
export const resultChangeRules = check(number('marksObtained', { max: 1000 }), text('reason'), text('evidence'));

export const feeItemRules = check(list('fees', 100), body('fees').notEmpty().withMessage('fees cannot be empty'), text('fees.*.title', 200), number('fees.*.amount'));
export const billClassRules = check(uuid('classId'), optList('fees', 100), body('fees').optional().notEmpty().withMessage('fees cannot be empty'), uuid('fees.*.fee'), number('fees.*.amount'),
  optUuid('feeStructureId'), optUuid('termId'));
export const billStudentRules = check(uuid('studentId'), optUuid('feeStructureId'), optUuid('termId'));
const particulars = [text('particulars.*.label', 200), number('particulars.*.amount')];
export const structureRules = check(oneOf('category', ['all', 'class', 'student']), list('particulars', 100), body('particulars').notEmpty().withMessage('particulars cannot be empty'),
  ...particulars, optUuid('classId'), optUuid('studentId'), optText('reason'));
export const structureUpdateRules = check(body('category').optional().isIn(['all', 'class', 'student']).withMessage('Invalid category'), optList('particulars', 100),
  body('particulars').optional().notEmpty().withMessage('particulars cannot be empty'), ...particulars, optUuid('classId'), optUuid('studentId'), optText('reason'));
export const paymentRules = check(number('amount', { min: 0.01 }), oneOf('method', ['cash', 'bank_transfer', 'card', 'mobile_money', 'cheque']), optUuid('invoiceId'),
  optText('reference', 200), optText('notes'));
export const reasonRules = check(text('reason'));

const accountText = ['bankLogo', 'instructions', 'accountHolderName', 'routingNumber', 'swiftCode'].map((f) => optText(f));
const required = ['bankName', 'bankAddress', 'bankNo'];
export const accountRules = check(...required.map((f) => text(f, 300)), ...accountText);
export const accountUpdateRules = check(...required.map((f) => body(f).optional().isString().trim().notEmpty().withMessage(`${f} cannot be empty`)), ...accountText, bool('isActive').optional());

const month = (v) => v.matches(/^\d{4}-(0[1-9]|1[0-2])$/).withMessage('salaryMonth must be YYYY-MM');
export const salaryRules = check(uuid('lecturerId'), oneOf('role', ['lecturer', 'admin']), month(body('salaryMonth')), date('date'), number('salary'), optNumber('bonus'), optNumber('deduction'), optText('remarks'));
export const salaryUpdateRules = check(number('salary').optional(), number('bonus').optional(), number('deduction').optional(), optText('remarks'));
export const monthParam = check(month(param('salaryMonth')));

const theme = [optText('description'), ...COLOURS.map((c) => body(c).optional().isHexColor().withMessage(`${c} must be a hex colour`)),
  body('fontFamily').optional().isString().trim().notEmpty().isLength({ max: 200 }).withMessage('fontFamily cannot be empty'),
  body('fontSize').optional().isInt({ min: 10, max: 20 }).withMessage('fontSize must be from 10 to 20').toInt(), optLink('logo'), optLink('favicon'), optLink('backgroundImage'), bool('isActive').optional()];
export const themeRules = check(text('name', 200), ...theme);
export const themeUpdateRules = check(body('name').optional().isString().trim().notEmpty().withMessage('name cannot be empty'), ...theme);
