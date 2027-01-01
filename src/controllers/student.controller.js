import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { out, outAll, paginate } from '../utils/rows.js';
import { sendFile } from '../services/file.service.js';
import * as imports from '../services/import.service.js';
import * as s from '../services/student.service.js';
import { deliver } from './auth.controller.js';

const ok = (fn, message) => async (req, res) => { await fn(req); res.json({ message }); deliver(); };

export const registerStudent = async (req, res) => {
  res.status(201).json({ data: await s.registerStudent(req.user, req.params.id, req.body ?? {}) });
  deliver();
};
export const linkPerson = ok((req) => s.linkPerson(req.user, req.params.id, req.body.personId), 'Records joined');

const view = (r) => ({
  ...out(r.person), ...out(r.student), personId: r.student.person_id, fullName: [r.person.first_name, r.person.middle_name, r.person.last_name].filter(Boolean).join(' '),
  emergencyContacts: outAll(r.contacts), educationHistory: outAll(r.education), enrolments: outAll(r.enrolments), history: outAll(r.history),
  courseRegistrations: outAll(r.registrations), idCards: outAll(r.cards),
});
export const list = async (req, res) => {
  const page = await s.listStudents(req.user, req.query);
  res.json({ ...page, data: outAll(page.data) });
};
export const get = async (req, res) => res.json({ data: view(await s.studentRecord(req.user, req.params.id)) });
export const me = async (req, res) => res.json({ data: view(await s.studentRecord(req.user, await s.ownStudentId(req.user))) });
export const updateMe = ok((req) => s.updateOwnProfile(req.user, req.body), 'Profile saved');
export const update = ok((req) => s.updateStudent(req.user, req.params.id, req.body), 'Student record saved');
export const setPhoto = ok((req) => s.setPhoto(req.user, req.params.id, req.file), 'Photo saved');
export const getPhoto = async (req, res) => {
  const fileId = await s.photoOf(req.user, req.params.id);
  if (!fileId) throw new HttpError(404, 'This student has no photo');
  await sendFile(db, res, fileId);
};

export const requestChange = async (req, res) =>
  res.status(202).json({ message: 'Sent for approval', data: out(await s.requestEnrolmentChange(req.user, req.params.enrolmentId, req.body)) });
export const offerings = async (req, res) => res.json({ data: outAll(await s.availableOfferings(req.user, req.params.enrolmentId, req.params.termId)) });
export const registerCourse = async (req, res) => res.status(201).json({ data: out(await s.registerCourse(req.user, req.params.enrolmentId, req.body)) });
export const dropCourse = ok((req) => s.dropCourse(req.user, req.params.enrolmentId, req.params.registrationId, req.body ?? {}), 'Course dropped');
export const issueCard = async (req, res) => res.status(201).json({ data: out(await s.issueCard(req.user, req.params.enrolmentId, req.body.validUntil)) });
export const verifyCard = async (req, res) => res.set('Cache-Control', 'no-store').json(await s.verifyCard(req.params.token));

export const importTemplate = (req, res) => res.type('text/csv').attachment('student-import-template.csv').send(`${imports.COLUMNS.join(',')}\r\n`);
export const previewImport = async (req, res) => {
  const batch = await imports.previewImport(req.user, req.body);
  res.status(201).json({ data: out(batch) });
};
export const listImports = async (req, res) => {
  const page = await paginate(db('import_batches').where({ kind: 'students' }).select('*'), req.query, [{ column: 'created_at', order: 'desc' }]);
  res.json({ ...page, data: outAll(page.data) });
};
export const getImport = async (req, res) => {
  const batch = await db('import_batches').where({ id: req.params.id, kind: 'students' }).first();
  if (!batch) throw new HttpError(404, 'Import not found');
  res.json({ data: { ...out(batch), rows: outAll(await db('import_rows').where({ batch_id: batch.id }).orderBy('row_number')) } });
};
export const commitImport = async (req, res) => res.json({ data: out(await imports.commitImport(req.user, req.params.id, req.body ?? {})) });
export const rollbackImport = ok((req) => imports.rollbackImport(req.user, req.params.id, req.body.reason), 'Import rolled back');
