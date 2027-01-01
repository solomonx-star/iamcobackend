import db from '../config/db.js';
import { audit } from '../services/audit.service.js';
import { publicUrl, saveFile, sendFile, signatureMatches } from '../services/file.service.js';
import HttpError from '../utils/httpError.js';

export const uploadProfilePhoto = async (req, res) => {
  const profilePhoto = await db.transaction(async (trx) => {
    const file = await saveFile(trx, req.file, req.user.id, { imagesOnly: true });
    await trx('persons').where({ id: req.user.personId }).update({ photo_file_id: file.id });
    await audit(trx, req.user, 'user.photo_changed', 'user', req.user.id);
    return publicUrl(file.id);
  });
  res.json({ message: 'Profile photo uploaded successfully', profilePhoto });
};
export const getProfilePhoto = async (req, res) => {
  const { photo_file_id: id } = await db('persons').where({ id: req.user.personId }).first('photo_file_id');
  if (!id) throw new HttpError(404, 'Profile photo not found');
  res.json({ profilePhoto: publicUrl(id) });
};

export const uploadLogo = async (req, res) => {
  const logoUrl = await db.transaction(async (trx) => {
    const file = await saveFile(trx, req.file, req.user.id, { imagesOnly: true });
    const url = publicUrl(file.id);
    const before = await trx('institution').first('id', 'logo');
    await trx('institution').where({ id: before.id }).update({ logo: url });
    await audit(trx, req.user, 'institution.updated', 'institution', before.id, { before: { logo: before.logo }, after: { logo: url } });
    return url;
  });
  res.json({ logoUrl });
};
export const uploadAssignmentFile = async (req, res) => {
  if (!['lecturer', 'student'].includes(req.user.role)) throw new HttpError(403, 'Access denied');
  const file = await saveFile(db, req.file, req.user.id, { office: true });
  res.status(201).json({ fileUrl: publicUrl(file.id), fileName: file.file_name });
};

export const openFile = async (req, res) => {
  if (!signatureMatches(req.params.id, req.params.signature)) throw new HttpError(404, 'File not found');
  await sendFile(db, res, req.params.id, { isPublic: true });
};
