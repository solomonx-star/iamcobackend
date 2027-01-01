import db from '../config/db.js';
import { out, outAll, toCsv } from '../utils/rows.js';
import * as s from '../services/application.service.js';
import { audit } from '../services/audit.service.js';
import { sendFile } from '../services/file.service.js';
import { runBulk } from '../services/applicationBulk.service.js';
import { offerLetterPdf } from '../finance/pdf.js';
import { sendBuffer } from '../utils/reply.js';
import { deliver } from './auth.controller.js';

const full = async (req, id) => {
  const d = await s.getApplication(req.user, id);
  return { ...out(d.application), form: out(d.form), ...Object.fromEntries(
    ['documents', 'history', 'interviews', 'offers', 'payments', 'reviews'].filter((k) => d[k]).map((k) => [k, outAll(d[k])])) };
};
// Runs an action, then returns the application as the caller is allowed to see it.
const act = (fn, status = 200) => async (req, res) => {
  const id = (await fn(req)) ?? req.params.id;
  res.status(status).json({ data: await full(req, id) });
  deliver();
};
const does = (fn) => act(async (req) => { await fn(req.user, req.params.id, req); });

export const start = act((req) => s.startApplication(req.user, req.body), 201);
export const mine = async (req, res) => res.json({ data: outAll((await s.myApplications(req.user)).map(({ duplicate_flags, assigned_to, ...a }) => a)) });
export const get = async (req, res) => res.json({ data: await full(req, req.params.id) });
export const save = does((u, id, req) => s.saveAnswers(u, id, req.body));
export const upload = async (req, res) => res.status(201).json({ data: out(await s.addDocument(req.user, req.params.id, req.body.type, req.file)) });
export const download = async (req, res) => sendFile(db, res, await s.documentForDownload(req.user, req.params.id, req.params.documentId));
export const submit = does((u, id) => s.submitApplication(u, id));
export const withdraw = does((u, id, req) => s.withdrawApplication(u, id, req.body.reason));
export const waiver = async (req, res) => res.status(202).json({ message: 'Sent for approval', data: out(await s.requestWaiver(req.user, req.params.id, req.body.reason)) });
export const respond = does((u, id, req) => s.respondToOffer(u, id, req.body.accept));
export const letter = async (req, res) => res.json({ data: await s.offerLetter(req.user, req.params.id) });
export const letterPdf = async (req, res) => {
  const l = await s.offerLetter(req.user, req.params.id);
  sendBuffer(res, `offer-${l.letterNumber}.pdf`, 'application/pdf', await offerLetterPdf(l));
};
export const bulk = async (req, res) => {
  res.json({ data: await runBulk(req.user, req.body) });
  deliver();
};

export const list = async (req, res) => {
  const page = await s.pageApplications(req.user, req.query);
  res.json({ ...page, data: outAll(page.data).map(({ answers, ...a }) => a) });
};
export const stats = async (req, res) => res.json({ data: await s.admissionsStats(req.user, req.query) });
export const exportCsv = async (req, res) => {
  const rows = await s.listApplications(req.user, req.query, 'applications.export').orderBy('a.submitted_at');
  await audit(db, req.user, 'application.exported', null, null, { after: { rows: rows.length, filters: req.query } });
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="applications.csv"', 'Cache-Control': 'no-store' });
  res.send(toCsv(rows, ['reference', 'first_name', 'last_name', 'email', 'phone', 'programme_name', 'campus_name', 'intake_code', 'delivery_mode', 'status', 'fee_status', 'submitted_at']));
};

export const assign = does((u, id, req) => s.assignApplication(u, id, req.body.userId));
export const startReview = does((u, id, req) => s.startReview(u, id, req.body?.note));
export const checkDocument = does((u, id, req) => s.checkDocument(u, id, req.params.documentId, req.body));
export const requestDocuments = does((u, id, req) => s.requestDocuments(u, id, req.body.message));
export const interview = does((u, id, req) => s.scheduleInterview(u, id, req.body));
export const interviewOutcome = does((u, id, req) => s.recordInterview(u, id, req.params.interviewId, req.body));
export const review = does((u, id, req) => s.addReview(u, id, req.body));
export const decide = does((u, id, req) => s.decide(u, id, req.body));
export const conditionsMet = does((u, id, req) => s.confirmConditions(u, id, req.body.note));
export const changeIntake = async (req, res) =>
  res.status(202).json({ message: 'Sent for approval', data: out(await s.requestIntakeChange(req.user, req.params.id, req.body)) });
export const recordPayment = async (req, res) => res.status(201).json({ data: out(await s.recordPayment(req.user, req.params.id, req.body)) });
export const verifyPayment = does((u, id, req) => s.verifyPayment(u, id, req.params.paymentId, req.body));
