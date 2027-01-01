import { isUtf8 } from 'buffer';
import { createHash, createHmac, timingSafeEqual } from 'crypto';
import HttpError from '../utils/httpError.js';

const TYPES = [
  ['application/pdf', (b) => b.subarray(0, 5).toString('latin1') === '%PDF-'],
  ['image/jpeg', (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  ['image/png', (b) => b.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'],
];
// Extra types for course material: video, sound and plain text such as CSV datasets.
const LEARNING_TYPES = [
  ['video/mp4', (b) => b.subarray(4, 8).toString('latin1') === 'ftyp'],
  ['audio/mpeg', (b) => b.subarray(0, 3).toString('latin1') === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && b[1] !== 0xd8)],
  ['text/plain', (b) => !b.includes(0) && isUtf8(b)],
];

// The type is read from the content. The browser's claim and the file extension are ignored.
// Files live in PostgreSQL: they survive redeploys on hosts without a disk and are covered by
// the same backup. Only this file changes if they later move to S3-compatible storage.
export const saveFile = async (trx, file, userId, { imagesOnly = false, office = false, learning = false } = {}) => {
  if (!file?.buffer?.length) throw new HttpError(400, 'A file is required');
  const isZip = file.buffer.subarray(0, 4).toString('hex') === '504b0304'; // also .docx, .xlsx and .pptx
  const mime = TYPES.find(([, test]) => test(file.buffer))?.[0] ?? ((office || learning) && isZip ? 'application/zip' : undefined)
    ?? (learning ? LEARNING_TYPES.find(([, test]) => test(file.buffer))?.[0] : undefined);
  if (!mime || (imagesOnly && !mime.startsWith('image/'))) {
    throw new HttpError(400, imagesOnly ? 'Only JPG and PNG images are accepted' : learning ? 'Only PDF, pictures, Office files, ZIP, MP4, MP3 and plain text or CSV are accepted'
      : `Only PDF, JPG${office ? ', PNG, Word, Excel, PowerPoint and ZIP' : ' and PNG'} files are accepted`);
  }
  const [row] = await trx('files').insert({
    file_name: file.originalname.replace(/[^\w.\- ]/g, '_').slice(-150),
    mime_type: mime,
    size_bytes: file.buffer.length,
    sha256: createHash('sha256').update(file.buffer).digest('hex'),
    content: file.buffer,
    uploaded_by: userId,
  }).returning(['id', 'file_name', 'mime_type', 'size_bytes']);
  return row;
};

export const sendFile = async (conn, res, fileId, { isPublic = false } = {}) => {
  const f = await conn('files').where({ id: fileId }).first();
  if (!f) throw new HttpError(404, 'File not found');
  res.set({
    'Content-Type': f.mime_type,
    'Content-Disposition': `${isPublic && f.mime_type.startsWith('image/') ? 'inline' : 'attachment'}; filename="${f.file_name}"`,
    'Cache-Control': isPublic ? 'public, max-age=86400' : 'private, no-store',
  });
  if (isPublic) res.set('Cross-Origin-Resource-Policy', 'cross-origin'); // the front end is on another address
  res.send(f.content);
};

// A link that works without signing in, for pictures and assignment files that pages load directly.
// The signature makes it unguessable. Never create one for applicant documents.
const sign = (id) => createHmac('sha256', process.env.JWT_SECRET).update(`file:${id}`).digest('base64url');
export const publicUrl = (id) => id && `${(process.env.PUBLIC_API_URL || '').replace(/\/$/, '')}/api/v1/files/${id}/${sign(id)}`;
export const signatureMatches = (id, signature) => {
  const [a, b] = [Buffer.from(sign(id)), Buffer.from(signature)];
  return a.length === b.length && timingSafeEqual(a, b);
};
