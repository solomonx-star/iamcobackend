// /api/v1/hr. Every path is described in docs/HR.md.
import { Router } from 'express';
import auth, { requireGlobalPermission as global, requirePermission as need } from '../middlewares/auth.js';
import { upload } from '../middlewares/upload.js';
import { csv, done, file, made, needAny, ok, waits, withFile } from '../utils/routeKit.js';
import { ids } from '../validators/common.js';
import * as contracts from './contracts.js';
import * as leave from './leave.js';
import * as life from './lifecycle.js';
import * as reports from './reports.js';
import * as reviews from './reviews.js';
import * as r from './rules.js';
import * as staff from './staff.js';

const id = ids('id');
const seen = r.filters(['campusId', 'departmentId', 'userId'], ['from', 'to'], ['status', 'kind', 'search', 'employmentType', 'month', 'open']);

export const publicStaffRouter = Router();
publicStaffRouter.get('/', ok(staff.publicStaff));

const router = Router();
router.use(auth);

// The signed-in member of staff
router.get('/me', ok((u) => staff.myFile(u)));
router.put('/me/emergency-contacts', r.contacts, done((u, q) => staff.saveEmergencyContacts(u, u.id, q.body.contacts)));
router.post('/me/background', r.background, made((u, q) => staff.addBackground(u, u.id, q.body)));
router.post('/me/documents', upload.single('file'), r.document, made((u, q) => staff.addDocument(u, u.id, q.body, q.file)));
router.post('/me/biography', r.biography, waits((u, q) => staff.proposeBiography(u, u.id, q.body.biography)));
router.get('/me/contracts', ok((u) => contracts.myContracts(u)));
router.post('/contracts/:id/accept', id, done((u, q) => contracts.acceptContract(u, q.params.id)));
router.get('/me/leave', ok((u) => leave.myLeave(u)));
router.get('/me/leave/balances', seen, ok((u, q) => leave.balances(u, u.id, q.query)));
router.post('/me/leave', withFile, r.leave, waits((u, q) => leave.requestLeave(u, u.id, q.body, q.file)));
router.get('/me/tasks', ok((u) => life.myTasks(u)));
router.get('/me/reviews', ok((u) => reviews.myReviews(u)));

// Staff files
router.get('/staff', need('hr.read'), seen, ok((u, q) => staff.listStaff(u, q.query)));
router.post('/staff', need('hr.manage'), r.newStaff, made((u, q) => staff.addStaff(u, q.body)));
router.get('/staff/:id', need('hr.read'), id, ok((u, q) => staff.getStaff(u, q.params.id)));
router.patch('/staff/:id', need('hr.manage'), id, r.staff, ok((u, q) => staff.updateStaff(u, q.params.id, q.body)));
router.post('/staff/:id/move', need('hr.manage'), id, r.move, ok((u, q) => staff.moveStaff(u, q.params.id, q.body)));
router.post('/staff/:id/revoke-access', need('hr.revoke_access'), id, r.reason, ok((u, q) => life.revokeAccess(u, q.params.id, q.body.reason)));
router.put('/staff/:id/emergency-contacts', need('hr.manage'), id, r.contacts, done((u, q) => staff.saveEmergencyContacts(u, q.params.id, q.body.contacts)));
router.post('/staff/:id/background', need('hr.manage'), id, r.background, made((u, q) => staff.addBackground(u, q.params.id, q.body)));
router.post('/background/:id/verify', need('hr.manage'), id, ok((u, q) => staff.verifyBackground(u, q.params.id)));
router.delete('/background/:id', id, done((u, q) => staff.removeBackground(u, q.params.id)));
router.post('/staff/:id/documents', need('hr.manage'), id, upload.single('file'), r.document, made((u, q) => staff.addDocument(u, q.params.id, q.body, q.file)));
router.get('/documents/:id/file', id, file((u, q) => staff.documentFile(u, q.params.id)));
router.post('/documents/:id/withdraw', need('hr.manage'), id, done((u, q) => staff.withdrawDocument(u, q.params.id)));
router.post('/staff/:id/biography', need('hr.manage'), id, r.biography, waits((u, q) => staff.proposeBiography(u, q.params.id, q.body.biography)));
router.delete('/staff/:id/biography', id, done((u, q) => staff.removeBiography(u, q.params.id)));

// Contracts
router.get('/contracts', need('hr.read'), seen, ok((u, q) => contracts.listContracts(u, q.query)));
router.post('/staff/:id/contracts', need('hr.manage'), id, withFile, r.contract, waits((u, q) => contracts.createContract(u, q.params.id, q.body, q.file)));
router.get('/contracts/:id', id, ok((u, q) => contracts.getContract(u, q.params.id)));
router.get('/contracts/:id/file', id, file((u, q) => contracts.contractFile(u, q.params.id)));
router.post('/contracts/:id/end', need('hr.manage'), id, r.endContract, done((u, q) => contracts.endContract(u, q.params.id, q.body)));

// Leave
const readsLeave = needAny('hr.read', 'approve.leave');
router.get('/leave-types', ok(leave.listTypes));
router.post('/leave-types', global('hr.manage'), r.leaveType(true), made((u, q) => leave.saveType(u, null, q.body)));
router.patch('/leave-types/:id', global('hr.manage'), id, r.leaveType(false), ok((u, q) => leave.saveType(u, q.params.id, q.body)));
router.get('/leave', readsLeave, seen, ok((u, q) => leave.listLeave(u, q.query)));
router.get('/leave/calendar', readsLeave, seen, ok((u, q) => leave.leaveCalendar(u, q.query)));
router.get('/leave/:id', id, ok((u, q) => leave.getLeave(u, q.params.id)));
router.get('/leave/:id/file', id, file((u, q) => leave.leaveFile(u, q.params.id)));
router.post('/leave/:id/cancel', id, done((u, q) => leave.cancelLeave(u, q.params.id)));
router.post('/staff/:id/leave', need('hr.manage'), id, withFile, r.leave, waits((u, q) => leave.requestLeave(u, q.params.id, q.body, q.file)));
router.get('/staff/:id/leave-balances', need('hr.read'), id, seen, ok((u, q) => leave.balances(u, q.params.id, q.query)));
router.put('/staff/:id/leave-entitlements', need('hr.manage'), id, r.entitlement, ok((u, q) => leave.setEntitlement(u, q.params.id, q.body)));

// Joining and leaving
router.get('/checklists', need('hr.read'), seen, ok((u, q) => life.listChecklists(u, q.query)));
router.post('/staff/:id/onboarding', need('hr.manage'), id, r.onboarding, made((u, q) => life.startOnboarding(u, q.params.id, q.body ?? {})));
router.post('/staff/:id/offboarding', need('hr.manage'), id, r.offboarding, made((u, q) => life.startOffboarding(u, q.params.id, q.body)));
router.get('/checklists/:id', need('hr.read'), id, ok((u, q) => life.getChecklist(u, q.params.id)));
router.post('/checklists/:id/tasks', need('hr.manage'), id, r.task, made((u, q) => life.addChecklistTask(u, q.params.id, q.body)));
router.post('/checklists/:id/complete', need('hr.manage'), id, r.complete, ok((u, q) => life.completeChecklist(u, q.params.id, q.body ?? {})));
router.post('/checklists/:id/cancel', need('hr.manage'), id, ok((u, q) => life.cancelChecklist(u, q.params.id)));
router.post('/tasks/:id/close', id, r.closeTask, done((u, q) => life.closeTask(u, q.params.id, q.body)));

// Performance reviews
router.get('/reviews', need('hr.read'), seen, ok((u, q) => reviews.listReviews(u, q.query)));
router.post('/staff/:id/reviews', need('hr.manage'), id, r.review, made((u, q) => reviews.createReview(u, q.params.id, q.body)));
router.get('/reviews/:id', id, ok((u, q) => reviews.getReview(u, q.params.id)));
router.put('/reviews/:id/self-assessment', id, r.selfAssessment, done((u, q) => reviews.saveSelfAssessment(u, q.params.id, q.body)));
router.put('/reviews/:id', id, r.reviewDraft, done((u, q) => reviews.saveReview(u, q.params.id, q.body)));
router.post('/reviews/:id/acknowledge', id, r.acknowledge, done((u, q) => reviews.acknowledgeReview(u, q.params.id, q.body ?? {})));
router.post('/reviews/:id/cancel', need('hr.manage'), id, done((u, q) => reviews.cancelReview(u, q.params.id)));

// Reports
router.get('/reports/attendance', need('hr.read'), seen, ok((u, q) => reports.attendanceReport(u, q.query)));
router.get('/reports/expiring', need('hr.read'), seen, ok((u, q) => reports.expiringStaffItems(u, q.query)));
router.get('/reports/payroll-inputs', need('payroll.manage'), seen, ok((u, q) => reports.payrollInputs(u, q.query)));
router.get('/reports/payroll-inputs.csv', need('payroll.manage'), seen, csv('payroll-inputs', (u, q) => reports.payrollCsv(u, q.query)));

export default router;
