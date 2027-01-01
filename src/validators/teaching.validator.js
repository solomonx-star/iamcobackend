// Rules for the timetable, teaching and learning routes.
import { body, param, query } from 'express-validator';
import { bool, check, date, dateTime, list, oneOf, optDateTime, optList, optText, optUuid, text, uuid } from './common.js';

const KINDS = ['lecture', 'tutorial', 'practical', 'lab', 'workshop', 'field_trip', 'revision', 'other'];
const MODES = ['in_person', 'online', 'blended', 'practical'];
const num = (f, min = 0, max = 100_000) => body(f).isFloat({ min, max }).withMessage(`${f} must be a number from ${min} to ${max}`).toFloat();
const int = (f, min = 1, max = 100_000) => body(f).isInt({ min, max }).withMessage(`${f} must be a whole number from ${min} to ${max}`).toInt();
const maybe = (rule) => rule.optional({ values: 'null' });
const given = (rule) => rule.optional(); // may be left out, but not null
const time = (f) => body(f).matches(/^([01]\d|2[0-3]):[0-5]\d$/).withMessage(`${f} must be a time (HH:MM)`);
const link = (f) => body(f).optional({ values: 'null' }).isURL({ protocols: ['http', 'https'], require_protocol: true }).isLength({ max: 2000 }).withMessage(`${f} must be a web address`);
const full = (f, max) => body(f).isArray({ min: 1, max }).withMessage(`${f} must be a list of 1 to ${max}`);
const bools = (...fs) => fs.map((f) => given(bool(f)));
const queryRules = ({ ids = [], dates = [], others = [] }) => [
  ...ids.map((f) => query(f).optional().isUUID().withMessage(`Invalid ${f}`)),
  ...dates.map((f) => query(f).optional().isDate({ format: 'YYYY-MM-DD', strictMode: true }).withMessage(`${f} must be a date (YYYY-MM-DD)`)), ...others];

export const reason = check(text('reason'));

// Timetable
export const campusQuery = check(...queryRules({ ids: ['campusId'] }));
export const periodQuery = check(...queryRules({ ids: ['subjectId', 'lecturerId', 'roomId', 'classId', 'cohortId', 'campusId', 'termId'], dates: ['from', 'to'] }));
const features = [optList('features', 30), body('features.*').isString().trim().isLength({ min: 1, max: 60 }).withMessage('Each feature must be a short text')];
const roomKind = oneOf('kind', ['classroom', 'computer_lab', 'lab', 'workshop', 'hall', 'meeting_room', 'other']);
const useState = oneOf('status', ['active', 'out_of_use']);
export const room = check(uuid('campusId'), text('code', 30), text('name', 200), given(roomKind), int('capacity'), ...features, given(useState));
export const roomUpdate = check(given(text('code', 30)), given(text('name', 200)), given(roomKind), given(int('capacity')), ...features, given(useState));
export const equipment = check(uuid('campusId'), text('name', 200), int('quantity', 0), given(useState));
export const equipmentUpdate = check(given(text('name', 200)), given(int('quantity', 0)), given(useState));
export const closure = check(optUuid('campusId'), text('name', 200), date('startsOn'), date('endsOn'));
export const booking = check(dateTime('startsAt'), dateTime('endsAt'), oneOf('purpose', ['event', 'maintenance']), text('title', 200));
export const freeRoomQuery = check(query('campusId').isUUID().withMessage('campusId is required'), query(['startsAt', 'endsAt']).isISO8601().withMessage('startsAt and endsAt must be dates and times'),
  query('capacity').optional().isInt({ min: 1 }).withMessage('capacity must be a whole number'));

const gear = [optList('equipment', 20), uuid('equipment.*.equipmentId'), given(int('equipment.*.quantity', 1, 1000))];
const sessionExtras = [given(oneOf('kind', KINDS)), optText('title', 300), given(oneOf('deliveryMode', MODES)), optUuid('roomId'), optText('place', 300), link('meetingLink'), ...gear, optText('overrideReason', 500)];
export const session = check(uuid('subjectId'), dateTime('startsAt'), dateTime('endsAt'), given(uuid('lecturerId')), optUuid('makesUpFor'), ...sessionExtras);
export const sessionUpdate = check(given(dateTime('startsAt')), given(dateTime('endsAt')), given(uuid('lecturerId')), ...sessionExtras);
export const series = check(uuid('subjectId'), given(date('from')), given(date('to')), given(uuid('lecturerId')), optList('meetings', 20), int('meetings.*.weekday', 1, 7), time('meetings.*.startsAt'), time('meetings.*.endsAt'),
  optUuid('meetings.*.roomId'), given(oneOf('meetings.*.kind', KINDS)), given(oneOf('meetings.*.deliveryMode', MODES)), link('meetings.*.meetingLink'), optList('meetings.*.equipment', 20), uuid('meetings.*.equipment.*.equipmentId'),
  given(int('meetings.*.equipment.*.quantity', 1, 1000)), optList('skipDates', 100), date('skipDates.*'), ...bools('dryRun', 'skipConflicts'), ...sessionExtras);
export const seriesCancel = check(text('reason'), optDateTime('from'));
export const delivery = check(given(int('taughtMinutes', 1, 1440)), optText('deliveryNote', 5000), optText('activities', 5000), optList('lessons', 50), uuid('lessons.*.lessonId'), given(bool('lessons.*.completed')));

// Staff side of teaching
export const offeringUpdate = check(maybe(int('capacity')), given(oneOf('status', ['open', 'closed', 'cancelled'])), given(oneOf('deliveryMode', MODES)),
  maybe(oneOf('studyPattern', ['morning', 'afternoon', 'evening', 'weekend', 'intensive', 'mixed'])));
export const offeringLink = check(body('offeringId').exists().withMessage('offeringId is required, or null to unlink'), optUuid('offeringId'));
export const allocation = check(uuid('lecturerId'), given(oneOf('role', ['lead', 'co_lecturer', 'assistant'])), maybe(num('plannedHours', 0, 2000)));
export const availability = check(optList('weekly', 50), int('weekly.*.weekday', 1, 7), time('weekly.*.startsAt'), time('weekly.*.endsAt'), optUuid('weekly.*.campusId'), maybe(num('maxWeeklyHours', 0.5, 100)));
export const absence = check(dateTime('startsAt'), dateTime('endsAt'));
const lessonExtras = [given(int('position')), maybe(int('week', 1, 60)), optText('objectives', 5000), optText('content', 50000), optText('activities', 5000), maybe(int('plannedMinutes', 1, 1440))];
export const lesson = check(text('title', 300), ...lessonExtras);
export const lessonUpdate = check(given(text('title', 300)), ...lessonExtras);
export const evaluation = check(text('title', 300), optUuid('lecturerId'), dateTime('opensAt'), dateTime('closesAt'), full('questions', 30), text('questions.*.key', 50), text('questions.*.label', 500), oneOf('questions.*.type', ['rating', 'text']));
export const evaluationAnswer = check(body('answers').isObject().withMessage('answers must be an object'));
export const observation = check(optUuid('lecturerId'), optUuid('sessionId'), date('observedOn'), text('strengths', 5000), optText('improvements', 5000), maybe(int('rating', 1, 5)));
export const response = check(text('response', 5000));
export const requirements = check(body('requirements').isArray({ max: 200 }).withMessage('requirements must be a list of at most 200'),
  oneOf('requirements.*.kind', ['practical_hours', 'lab', 'workshop', 'internship', 'industrial_attachment', 'competency', 'capstone']), text('requirements.*.title', 300), optText('requirements.*.description', 5000),
  optUuid('requirements.*.courseId'), maybe(num('requirements.*.hoursRequired', 0.1, 100_000)), given(bool('requirements.*.isRequired')));
export const practical = check(uuid('requirementId'), date('doneOn'), oneOf('outcome', ['hours', 'achieved', 'not_yet']), maybe(num('hours', 0, 1000)), optText('note', 2000));

// Learning
const moduleExtras = [given(int('position')), maybe(int('week', 1, 60)), optText('summary', 5000), optDateTime('releasesAt'), ...bools('needsPrevious', 'published')];
export const courseModule = check(text('title', 300), ...moduleExtras);
export const moduleUpdate = check(given(text('title', 300)), ...moduleExtras);
const materialKind = oneOf('kind', ['note', 'slides', 'document', 'video', 'link', 'dataset', 'practical_file', 'reading']);
const materialExtras = [given(int('position')), optText('body', 200_000), link('url'), optUuid('fileId'), optDateTime('releasesAt'), ...bools('isRequired', 'published')];
export const material = check(materialKind, text('title', 300), ...materialExtras);
export const materialUpdate = check(given(materialKind), given(text('title', 300)), ...materialExtras);
export const completion = check(given(bool('completed')));
export const fileStart = check(text('fileName', 200), int('sizeBytes', 1, 2_000_000_000), body('sha256').optional({ values: 'null' }).isHash('sha256').withMessage('sha256 must be a SHA-256 checksum'));
export const chunkParams = check(param('id').isUUID().withMessage('Invalid id'), param('position').isInt({ min: 0, max: 100_000 }).withMessage('Invalid piece number').toInt());

export const extension = check(uuid('studentId'), dateTime('dueAt'), text('reason'), given(int('extraMinutes', 0, 600)));
export const returnWork = check(text('feedback', 5000), dateTime('resubmitBy'), given(bool('onlyThisStudent')));
export const groups = check(body('groups').isArray({ max: 200 }).withMessage('groups must be a list of at most 200'), optUuid('groups.*.id'), text('groups.*.name', 100), body('groups.*.studentIds').isArray({ max: 200 }).withMessage('studentIds must be a list'),
  uuid('groups.*.studentIds.*'));
export const peerAllocation = check(int('perStudent', 1, 5), dateTime('dueAt'));
export const peerReview = check(maybe(int('rating', 1, 5)), text('comments', 5000));
export const hidden = check(bool('hidden'));
export const flag = check(optUuid('submissionId'), optUuid('attemptId'), body().custom((b) => Boolean(b?.submissionId) !== Boolean(b?.attemptId)).withMessage('Give a submissionId or an attemptId'), text('concern', 5000),
  maybe(num('similarityPercentage', 0, 100)), link('reportUrl'));
export const flagClose = check(oneOf('status', ['cleared', 'referred']), text('note'));

export const bank = check(text('title', 300));
const TYPES = ['multiple_choice', 'true_false', 'short_answer', 'essay', 'matching', 'file'];
export const questions = check(full('questions', 200), oneOf('questions.*.type', TYPES), text('questions.*.prompt', 10_000), optText('questions.*.explanation', 5000), optText('questions.*.topic', 200), maybe(oneOf('questions.*.difficulty', ['easy', 'medium', 'hard'])), optText('questions.*.learningOutcome', 1000), given(num('questions.*.marks', 0.01, 1000)));
export const questionUpdate = check(given(text('prompt', 10_000)), optText('explanation', 5000), optText('topic', 200), maybe(oneOf('difficulty', ['easy', 'medium', 'hard'])), optText('learningOutcome', 1000), given(num('marks', 0.01, 1000)));
const quizExtras = [optUuid('moduleId'), optText('instructions', 10_000), optDateTime('opensAt'), maybe(int('timeLimitMinutes', 1, 1440)), given(int('maxAttempts', 1, 50)), given(oneOf('attemptPolicy', ['best', 'latest', 'first'])),
  ...bools('shuffleQuestions', 'shuffleOptions', 'needsOriginality'), maybe(int('questionsPerAttempt', 1, 500)), given(oneOf('showAnswers', ['never', 'after_submit', 'after_close']))];
export const quiz = check(text('title', 300), dateTime('closesAt'), ...quizExtras);
export const quizUpdate = check(given(text('title', 300)), given(dateTime('closesAt')), ...quizExtras);
export const quizQuestions = check(list('questions', 500), uuid('questions.*.questionId'), given(num('questions.*.marks', 0.01, 1000)));
export const start = check(given(bool('originalityAccepted')));
export const answers = check(full('answers', 500), uuid('answers.*.questionId'), optUuid('answers.*.fileId'));
export const attemptMarks = check(body('marks').isArray({ max: 500 }).withMessage('marks must be a list'), uuid('marks.*.questionId'), num('marks.*.score', 0, 1000), optText('marks.*.feedback', 5000), optText('feedback', 5000));

export const topic = check(oneOf('kind', ['announcement', 'discussion', 'question']), text('title', 300), text('body', 20_000), optUuid('moduleId'), optUuid('groupId'), optUuid('clientRef'), ...bools('isPinned', 'isLocked', 'reviewPosts'));
export const topicUpdate = check(...bools('isPinned', 'isLocked', 'reviewPosts', 'hidden'), optText('reason'));
export const post = check(text('body', 20_000), optUuid('replyTo'), optUuid('clientRef'));
export const postEdit = check(text('body', 20_000));
export const postModeration = check(oneOf('status', ['visible', 'hidden']), optText('reason'));
export const poll = check(text('question', 500), body('options').isArray({ min: 2, max: 10 }).withMessage('options must be a list of 2 to 10'), text('options.*', 200), given(bool('allowsMany')), optDateTime('closesAt'));
export const pollVote = check(full('choices', 10), int('choices.*', 0, 9));
export const note = check(text('note'));
