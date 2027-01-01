import db from '../config/db.js';
import { out } from '../utils/rows.js';
import * as cases from '../services/academicCase.service.js';
import * as docs from '../services/academicDocument.service.js';
import * as boards from '../services/board.service.js';
import { documentPdf } from '../services/documentPdf.service.js';
import * as exams from '../services/exam.service.js';
import { sendFile } from '../services/file.service.js';
import * as books from '../services/gradebook.service.js';
import * as policies from '../services/gradingPolicy.service.js';
import { deliver } from './auth.controller.js';

const data = (fn, status = 200) => async (req, res) => { res.status(status).json({ data: await fn(req) }); deliver(); };
const done = (fn, message) => async (req, res) => { await fn(req); res.json({ message }); deliver(); };
const pending = (fn) => async (req, res) => { res.status(202).json({ message: 'Sent for approval', data: out(await fn(req)) }); deliver(); };
const file = (fn) => async (req, res) => sendFile(db, res, await fn(req));

export const listPolicies = data((r) => policies.listPolicies(r.query));
export const createPolicy = data((r) => policies.createPolicy(r.user, r.body), 201);
export const updatePolicy = data((r) => policies.updatePolicy(r.user, r.params.id, r.body));
export const submitPolicy = pending((r) => policies.submitPolicy(r.user, r.params.id, r.body.reason));

export const listGradebooks = data((r) => books.listGradebooks(r.user, r.query));
export const createGradebook = data((r) => books.createGradebook(r.user, r.body), 201);
export const getGradebook = data((r) => books.getGradebook(r.user, r.params.id));
export const savePlan = data((r) => books.savePlan(r.user, r.params.id, r.body.components));
export const setMarker = done((r) => books.setMarker(r.user, r.params.id, r.body.markerId), 'Marker saved');
export const enterMarks = data((r) => books.enterMarks(r.user, r.params.id, r.body.marks));
export const syncMarks = data((r) => books.syncMarks(r.user, r.params.id, { missingAsZero: r.body?.missingAsZero === true }));
export const submitGradebook = done((r) => books.submitGradebook(r.user, r.params.id, r.body?.note), 'Marks submitted for moderation');
export const moderateGradebook = done((r) => books.moderateGradebook(r.user, r.params.id, r.body), 'Moderation recorded');
export const approveGradebook = done((r) => books.approveGradebook(r.user, r.params.id, r.body), 'Decision recorded');
export const releaseGradebooks = data(async (r) => ({ released: await books.releaseGradebooks(r.user, r.body.gradebookIds) }));
export const requestMarkChange = pending((r) => books.requestMarkChange(r.user, r.params.id, r.body, r.file));
export const changeEvidence = file((r) => books.changeEvidence(r.user, r.params.approvalId));
export const createResit = data((r) => books.createResit(r.user, r.params.id, r.body ?? {}), 201);
export const withholdResult = done((r) => books.setWithheld(r.user, r.params.id, { withheld: true, reason: r.body.reason }), 'Result withheld');
export const restoreResult = done((r) => books.setWithheld(r.user, r.params.id, { withheld: false, reason: r.body.reason }), 'Result restored');

export const listPeriods = data(() => exams.listPeriods());
export const createPeriod = data((r) => exams.createPeriod(r.user, r.body), 201);
export const getPeriod = data((r) => exams.getPeriod(r.user, r.params.id));
export const publishPeriod = done((r) => exams.publishPeriod(r.user, r.params.id), 'Exam timetable published');
export const createExam = data((r) => exams.createExam(r.user, r.params.id, r.body), 201);
export const getExam = data((r) => exams.getExam(r.user, r.params.id));
export const updateExam = data((r) => exams.updateExam(r.user, r.params.id, r.body));
export const cancelExam = done((r) => exams.cancelExam(r.user, r.params.id, r.body.reason), 'Exam cancelled');
export const setSittings = data((r) => exams.setSittings(r.user, r.params.id, r.body.sittings));
export const refreshCandidates = data((r) => exams.refreshCandidates(r.user, r.params.id));
export const assignSeats = data((r) => exams.assignSeats(r.user, r.params.id));
export const updateCandidate = data((r) => exams.updateCandidate(r.user, r.params.id, r.params.studentId, r.body));
export const myExams = data((r) => exams.myExams(r.user));
export const myInvigilation = data((r) => exams.myInvigilation(r.user));
export const examAttendance = done((r) => exams.recordAttendance(r.user, r.params.id, r.body.records), 'Exam attendance saved');
export const reportIncident = data((r) => exams.reportIncident(r.user, r.params.id, r.body), 201);
export const listIncidents = data((r) => exams.listIncidents(r.user, r.params.id));

export const listBoards = data((r) => boards.listBoards(r.user, r.query));
export const createBoard = data((r) => boards.createBoard(r.user, r.body), 201);
export const getBoard = data((r) => boards.getBoard(r.user, r.params.id));
export const updateBoard = data((r) => boards.updateBoard(r.user, r.params.id, r.body));
export const refreshBoard = data((r) => boards.refreshBoard(r.user, r.params.id));
export const decide = done((r) => boards.decide(r.user, r.params.id, r.params.enrolmentId, r.body), 'Decision saved');
export const confirmBoard = done((r) => boards.confirmBoard(r.user, r.params.id), 'Board confirmed');
export const myProgress = data((r) => boards.myProgress(r.user));
export const studentProgress = data((r) => boards.studentProgress(r.user, r.params.studentId));

export const openCase = data((r) => (r.body.kind === 'misconduct' ? cases.openMisconduct(r.user, r.body, r.file) : cases.openByStudent(r.user, r.body, r.file)), 201);
export const listCases = data((r) => cases.listCases(r.user, r.query));
export const myCases = data((r) => cases.myCases(r.user));
export const getCase = data((r) => cases.getCase(r.user, r.params.id));
export const assignCase = done((r) => cases.assign(r.user, r.params.id, r.body.userId), 'Case assigned');
export const addNote = done((r) => cases.addNote(r.user, r.params.id, { body: r.body.body, visibleToStudent: [true, 'true'].includes(r.body.visibleToStudent) }, r.file), 'Note added');
export const withdrawCase = done((r) => cases.withdraw(r.user, r.params.id), 'Case withdrawn');
export const decideCase = done((r) => cases.decideCase(r.user, r.params.id, r.body), 'Decision recorded');
export const caseFile = file((r) => cases.caseFile(r.user, r.params.id, r.params.eventId));

export const issueTranscript = data((r) => docs.issueTranscript(r.user, r.body), 201);
export const requestCertificate = pending((r) => docs.requestCertificate(r.user, r.body));
export const listDocuments = data((r) => docs.listDocuments(r.user, r.query));
export const myDocuments = data((r) => docs.myDocuments(r.user));
export const getDocument = data((r) => docs.getDocument(r.user, r.params.id));
export const revokeDocument = done((r) => docs.revoke(r.user, r.params.id, r.body.reason), 'Document revoked');
export const documentFile = async (req, res) => {
  const d = await docs.openDocument(req.user, req.params.id);
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${d.serial.replace(/[^\w-]/g, '-')}.pdf"`, 'Cache-Control': 'private, no-store' }).send(await documentPdf(d));
};
export const verify = async (req, res) => res.set('Cache-Control', 'no-store').json(await docs.verify(req.params.token));
