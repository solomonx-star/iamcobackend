// /api/v1/quality. Every path is described in docs/CAREERS_AND_QUALITY.md.
import { Router } from 'express';
import { body, query } from 'express-validator';
import auth, { requireGlobalPermission as global, requirePermission as need } from '../middlewares/auth.js';
import { upload } from '../middlewares/upload.js';
import { done, file, h, made, pdf, sendBuffer, waits, words } from '../utils/reply.js';
import { bool, check, date, ids, list, oneOf, optDate, optList, optText, optUuid, text, uuid } from '../validators/common.js';
import * as pol from './policies.js';
import * as reg from './regulatory.js';
import * as rev from './reviews.js';

const maybe = (...rules) => rules.map((x) => x.optional());
const int = (f, min, max) => body(f).isInt({ min, max }).withMessage(`${f} must be a whole number from ${min} to ${max}`).toInt();
const notFuture = (f) => date(f).bail().custom((v) => v <= new Date().toISOString().slice(0, 10)).withMessage(`${f} cannot be in the future`);
const filters = check(...['programmeId', 'campusId', 'ownerId', 'reviewId'].map((f) => query(f).optional().isUUID().withMessage(`Invalid ${f}`)), ...['status', 'kind', 'category', 'risk', 'overdue', 'waiting'].map((f) => query(f).optional().isString().isLength({ max: 100 }).withMessage(`${f} must be text`)));
const reason = check(text('reason'));
const KINDS = ['programme_review', 'course_evaluation', 'teaching_review', 'moderation_review', 'internal_audit', 'external_audit', 'service_review'];
const RISKS = ['low', 'medium', 'high', 'critical'];

const r = Router();
const id = ids('id');
r.use(auth);

// ---- Policies ----
const policies = global('policies.manage');
const policyFields = [text('code', 50), text('title', 300), text('category', 100), uuid('ownerId')];
const policyOptions = [oneOf('access', ['everyone', 'staff', 'restricted']).optional(), optList('roleCodes', 50), bool('needsAcknowledgement').optional(), int('reviewMonths', 1, 120).optional({ values: 'null' })];
r.get('/library', filters, h((q) => pol.library(q.user, q.query)));
r.get('/library/:id', id, h((q) => pol.readPolicy(q.user, q.params.id)));
r.post('/library/:id/acknowledge', id, check(uuid('versionId')), done((q) => pol.acknowledge(q.user, q.params.id, q.body.versionId)));
r.get('/policy-versions/:id/file', id, file((q) => pol.versionFile(q.user, q.params.id)));
r.get('/policies', policies, filters, h((q) => pol.listPolicies(q.query)));
r.post('/policies', policies, check(...policyFields, ...policyOptions), made((q) => pol.savePolicy(q.user, null, q.body)));
r.get('/policies/:id', policies, id, h((q) => pol.getPolicy(q.params.id)));
r.patch('/policies/:id', policies, id, check(...maybe(...policyFields), ...policyOptions), h((q) => pol.savePolicy(q.user, q.params.id, q.body)));
r.put('/policies/:id/draft', policies, id, upload.single('file'), check(optText('body', 200_000), text('changeSummary'), date('effectiveFrom'), optDate('reviewOn')), h((q) => pol.saveVersion(q.user, q.params.id, q.body, q.file)));
r.post('/policies/:id/submit', policies, id, reason, waits((q) => pol.submitVersion(q.user, q.params.id, q.body.reason)));
r.post('/policies/:id/retire', policies, id, reason, done((q) => pol.retirePolicy(q.user, q.params.id, q.body.reason)));
r.get('/policies/:id/acknowledgements', policies, id, filters, h((q) => pol.acknowledgements(q.params.id, q.query)));

// ---- Evidence, reviews and actions ----
const read = need('quality.read');
const manage = global('quality.manage');
r.get('/evidence', read, filters, h((q) => rev.listEvidence(q.user, q.query)));
r.post('/evidence', manage, upload.single('file'), words('isConfidential'), check(oneOf('category', reg.CATEGORIES), text('title', 300), optText('description', 5000), optUuid('programmeId'), optUuid('campusId'), optText('issuedBy', 300), optText('referenceNumber', 200), optDate('issuedOn'), optDate('expiresOn'), bool('isConfidential').optional(), optUuid('replacesId')),
  made((q) => rev.addEvidence(q.user, q.body, q.file)));
r.get('/evidence/:id/file', read, id, file((q) => rev.evidenceFile(q.user, q.params.id)));
r.post('/evidence/:id/archive', manage, id, reason, done((q) => rev.archiveEvidence(q.user, q.params.id, q.body.reason)));

const reviewFields = [oneOf('kind', KINDS), text('title', 300), text('scope', 5000), uuid('leadId'), date('startsOn'), date('endsOn')];
const reviewOptions = [optUuid('programmeId'), optUuid('courseId'), optUuid('campusId')];
r.get('/reviews', read, filters, h((q) => rev.listReviews(q.user, q.query)));
r.post('/reviews', manage, check(...reviewFields, ...reviewOptions), made((q) => rev.saveReview(q.user, null, { ...q.body, status: undefined })));
r.get('/reviews/:id', read, id, h((q) => rev.getReview(q.user, q.params.id)));
r.patch('/reviews/:id', manage, id, check(...maybe(...reviewFields), ...reviewOptions, oneOf('status', ['planned', 'in_progress', 'cancelled']).optional()), h((q) => rev.saveReview(q.user, q.params.id, q.body)));
r.post('/reviews/:id/complete', manage, id, check(text('summary', 20_000), optDate('from'), optDate('to')), h((q) => rev.completeReview(q.user, q.params.id, q.body)));

r.get('/my/actions', h((q) => rev.myActions(q.user)));
r.get('/actions', read, filters, h((q) => rev.listActions(q.user, q.query)));
r.post('/actions', manage, check(optUuid('reviewId'), text('finding', 5000), text('action', 5000), oneOf('risk', RISKS), uuid('ownerId'), optUuid('programmeId'), optUuid('campusId'), date('dueOn')), made((q) => rev.addAction(q.user, q.body)));
r.get('/actions/:id', id, h((q) => rev.getAction(q.user, q.params.id)));
r.patch('/actions/:id', manage, id, check(...maybe(text('action', 5000), oneOf('risk', RISKS), uuid('ownerId'), date('dueOn')), text('reason')), h((q) => rev.changeAction(q.user, q.params.id, q.body)));
r.post('/actions/:id/updates', id, upload.single('file'), check(text('note', 5000)), made((q) => rev.addUpdate(q.user, q.params.id, q.body.note, q.file)));
r.get('/actions/:id/updates/:updateId/file', ids('id', 'updateId'), file((q) => rev.updateFile(q.user, q.params.id, q.params.updateId)));
r.post('/actions/:id/close', id, reason, waits((q) => rev.askToClose(q.user, q.params.id, q.body.reason)));

// ---- Learning outcomes ----
r.get('/outcomes/:id', read, id, h((q) => rev.outcomeMap(q.user, q.params.id)));
r.put('/outcomes/:id', manage, id, check(list('outcomes', 100), text('outcomes.*.code', 30), text('outcomes.*.description', 2000), optList('outcomes.*.courses', 200), uuid('outcomes.*.courses.*.courseId'), oneOf('outcomes.*.courses.*.level', ['introduced', 'developed', 'assessed']), optText('outcomes.*.courses.*.howAssessed')),
  h((q) => rev.saveOutcomeMap(q.user, q.params.id, q.body.outcomes)));

// ---- Reports to regulators ----
const allRead = global('quality.read');
r.get('/report-templates', allRead, filters, h((q) => reg.listTemplates(q.query)));
r.get('/report-templates/choices', manage, h(reg.sectionChoices));
r.post('/report-templates', manage, check(text('code', 50), text('name', 300), text('agency', 300), text('requirementSource', 2000), list('sections', 50).bail().notEmpty().withMessage('Add at least one section')), made((q) => reg.saveTemplate(q.user, q.body)));
r.post('/report-templates/:id/submit', manage, id, reason, waits((q) => reg.submitTemplate(q.user, q.params.id, q.body.reason)));
r.get('/reports', allRead, filters, h((q) => reg.listReports(q.user, q.query)));
r.post('/reports', manage, check(uuid('templateId'), text('title', 300), date('periodFrom'), date('periodTo'), optDate('dueOn')), made((q) => reg.createReport(q.user, q.body)));
r.get('/reports/:id', allRead, id, h((q) => reg.getReport(q.user, q.params.id)));
r.get('/reports/:id/pdf', allRead, id, pdf('regulatory-report', (q) => reg.reportPdf(q.user, q.params.id)));
r.get('/reports/:id/registers/:key.xlsx', allRead, id, async (q, res) => sendBuffer(res, 'register.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', await reg.reportRegister(q.user, q.params.id, q.params.key)));
r.patch('/reports/:id', manage, id, check(text('title', 300).optional(), optDate('dueOn'), body('answers').optional().isObject().withMessage('answers must be an object'), optList('evidenceIds', 500), uuid('evidenceIds.*')), done((q) => reg.editReport(q.user, q.params.id, q.body)));
r.post('/reports/:id/submit', manage, id, reason, waits((q) => reg.submitReport(q.user, q.params.id, q.body.reason)));
r.post('/reports/:id/sent', manage, id, check(notFuture('sentOn').optional(), optText('sentHow', 500), optText('agencyReference', 200), optText('agencyResponse', 10_000)), h((q) => reg.recordSending(q.user, q.params.id, q.body)));

// ---- Retention ----
const keep = global('retention.manage');
r.get('/retention-rules', allRead, h(reg.listRules));
r.post('/retention-rules', keep, check(text('recordType', 200), int('keepMonths', 1, 1200), text('countedFrom', 300), text('basis'), text('disposalMethod', 500), oneOf('settingKey', ['retention.leads_months', 'retention.web_events_months']).optional({ values: 'null' }), text('reason')), waits((q) => reg.proposeRule(q.user, q.body)));
r.get('/disposals', allRead, filters, h((q) => reg.listDisposals(q.query)));
r.post('/disposals', keep, check(uuid('ruleId'), text('description'), optDate('recordsFrom'), date('recordsTo'), int('quantity', 1, 100_000_000), text('reason')), waits((q) => reg.proposeDisposal(q.user, q.body)));
r.post('/disposals/:id/done', keep, id, check(notFuture('doneOn'), text('method', 500), optText('witnessedBy', 200)), h((q) => reg.recordDisposal(q.user, q.params.id, q.body)));
export default r;
