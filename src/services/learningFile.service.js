// Large files over poor connections: uploads arrive in pieces, downloads can resume.
import { createHash } from 'crypto';
import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { saveFile } from './file.service.js';
import { getSetting } from './settings.service.js';
import { enterSubject } from './subjectAccess.service.js';
import { assertMaterialOpen } from './coursePage.service.js';

export const CHUNK = 256 * 1024;
const DAY = 86_400_000;

export const startUpload = async (actor, { fileName, sizeBytes, sha256 }) => {
  const max = await getSetting('learning.max_file_mb');
  if (sizeBytes > max * 1024 * 1024) throw new HttpError(413, `Files can be at most ${max} MB. Share longer videos as a link`);
  const { n } = await db('file_uploads').where({ user_id: actor.id }).whereNull('file_id').where('created_at', '>', new Date(Date.now() - DAY)).count({ n: '*' }).first();
  if (n >= 20) throw new HttpError(429, 'Finish or wait for your earlier uploads first');
  const [u] = await db('file_uploads').insert({ user_id: actor.id, file_name: fileName, size_bytes: sizeBytes, chunk_size: CHUNK, sha256: sha256?.toLowerCase() ?? null }).returning('*');
  return uploadState(u);
};
const uploadState = async (u) => {
  const received = await db('file_upload_chunks').where({ upload_id: u.id }).orderBy('position').pluck('position');
  return { uploadId: u.id, chunkSize: u.chunk_size, totalChunks: Math.ceil(u.size_bytes / u.chunk_size), received, fileId: u.file_id };
};
const ownUpload = async (conn, actor, id, lock) => {
  const q = conn('file_uploads').where({ id, user_id: actor.id }).first();
  const u = await (lock ? q.forUpdate() : q);
  if (!u) throw new HttpError(404, 'Upload not found');
  return u;
};
export const getUpload = async (actor, id) => uploadState(await ownUpload(db, actor, id));

// Sending the same piece again replaces it, so a client can always retry.
export const putChunk = async (actor, id, position, content) => {
  const u = await ownUpload(db, actor, id);
  if (u.file_id) return uploadState(u);
  const last = Math.ceil(u.size_bytes / u.chunk_size) - 1;
  if (position > last) throw new HttpError(400, `This file has pieces 0 to ${last}`);
  const size = position === last ? u.size_bytes - last * u.chunk_size : u.chunk_size;
  if (!Buffer.isBuffer(content) || content.length !== size) throw new HttpError(400, `Piece ${position} must be ${size} bytes of application/octet-stream`);
  await db('file_upload_chunks').insert({ upload_id: id, position, content }).onConflict(['upload_id', 'position']).merge();
  return uploadState(u);
};
export const finishUpload = (actor, id) => db.transaction(async (trx) => {
  const u = await ownUpload(trx, actor, id, true);
  if (!u.file_id) {
    const chunks = await trx('file_upload_chunks').where({ upload_id: id }).orderBy('position').pluck('content');
    const buffer = Buffer.concat(chunks);
    if (buffer.length !== u.size_bytes) throw new HttpError(409, 'Some pieces are missing');
    if (u.sha256 && createHash('sha256').update(buffer).digest('hex') !== u.sha256) throw new HttpError(409, 'The file was damaged on the way. Send it again');
    const file = await saveFile(trx, { buffer, originalname: u.file_name }, actor.id, { learning: true });
    await trx('file_upload_chunks').where({ upload_id: id }).del();
    await trx('file_uploads').where({ id }).update({ file_id: file.id });
    u.file_id = file.id;
  }
  const f = await trx('files').where({ id: u.file_id }).first('id', 'file_name', 'mime_type', 'size_bytes');
  return { fileId: f.id, fileName: f.file_name, mimeType: f.mime_type, sizeBytes: f.size_bytes };
});
export const dropStaleUploads = () => db('file_uploads').whereNull('file_id').where('created_at', '<', new Date(Date.now() - 2 * DAY)).del();

// A file can only be attached by the person who uploaded it. Otherwise an id would be enough to read anyone's file.
export const assertOwnFile = async (conn, actor, fileId) => {
  if (!fileId) return;
  if (!(await conn('files').where({ id: fileId, uploaded_by: actor.id }).first('id'))) throw new HttpError(400, 'Upload the file first');
};

// Passes if any place the file is used in is open to this person.
const assertMayOpen = async (actor, fileId) => {
  if (await db('files').where({ id: fileId, uploaded_by: actor.id }).first('id')) return;
  const attempt = async (fn) => { try { return await fn(); } catch (err) { if (err instanceof HttpError) return false; throw err; } };
  for (const m of await db('materials').where({ file_id: fileId }).whereNull('removed_at').pluck('id')) {
    if (await attempt(() => assertMaterialOpen(db, actor, m))) return;
  }
  const inSubject = (subjectId, allowed = () => true) => attempt(async () => allowed(await enterSubject(db, actor, subjectId)));
  for (const a of await db('assignments').where({ file_id: fileId }).whereNull('cancelled_at')) {
    if (await inSubject(a.subject_id, (r) => r.reader || !a.opens_at || a.opens_at <= new Date())) return;
  }
  const handedIn = await db('submissions as x').join('assignments as a', 'a.id', 'x.assignment_id').join('students as st', 'st.id', 'x.student_id')
    .leftJoin('submission_versions as v', 'v.submission_id', 'x.id').where((q) => q.where('x.file_id', fileId).orWhere('v.file_id', fileId)).select('x.id', 'a.subject_id', 'st.person_id');
  for (const x of handedIn) {
    if (x.person_id === actor.personId || await inSubject(x.subject_id, (r) => r.reader)) return;
    if (await db('peer_reviews as r').join('students as st', 'st.id', 'r.reviewer_id').where({ 'r.submission_id': x.id, 'st.person_id': actor.personId }).first('r.id')) return;
  }
  const answers = await db('quiz_answers as n').join('quiz_attempts as t', 't.id', 'n.attempt_id').join('quizzes as q', 'q.id', 't.quiz_id').where({ 'n.file_id': fileId, 'q.purpose': 'class' }).select('q.subject_id');
  for (const n of answers) if (await inSubject(n.subject_id, (r) => r.reader)) return;
  throw new HttpError(404, 'File not found');
};

// Answers Range requests, so a download that stops continues where it left off, and a file already on the phone is not sent again.
export const sendLearningFile = async (actor, req, res) => {
  const { fileId } = req.params;
  await assertMayOpen(actor, fileId);
  const f = await db('files').where({ id: fileId }).first('file_name', 'mime_type', 'size_bytes', 'sha256');
  const etag = `"${f.sha256}"`;
  res.set({ ETag: etag, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-cache, no-transform', 'Content-Type': f.mime_type, 'Content-Disposition': `attachment; filename="${f.file_name}"` });
  if (req.get('if-none-match') === etag) return res.status(304).end();
  let [start, end] = [0, f.size_bytes - 1];
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.get('range') ?? '');
  if (m && (m[1] || m[2]) && (!req.get('if-range') || req.get('if-range') === etag)) {
    if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(end, Number(m[2])); } else start = Math.max(0, f.size_bytes - Number(m[2]));
    if (start > end) return res.status(416).set('Content-Range', `bytes */${f.size_bytes}`).end();
    res.status(206).set('Content-Range', `bytes ${start}-${end}/${f.size_bytes}`);
  }
  res.set('Content-Length', String(end - start + 1));
  if (req.method === 'HEAD') return res.end();
  for (let at = start; at <= end && !res.destroyed; at += 1024 * 1024) {
    const { part } = await db('files').where({ id: fileId }).first(db.raw('substring(content FROM ?::int FOR ?::int) AS part', [at + 1, Math.min(1024 * 1024, end - at + 1)]));
    if (!res.write(part)) await new Promise((resolve) => { res.once('drain', resolve); res.once('close', resolve); });
  }
  return res.end();
};
