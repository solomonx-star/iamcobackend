import db from '../config/db.js';
import { audit } from '../services/audit.service.js';
import HttpError from '../utils/httpError.js';
import { out, outAll, paginate, pick } from '../utils/rows.js';

export const COLOURS = ['primary', 'secondary', 'accent', 'success', 'danger', 'warning', 'info', 'dark', 'light'];
const FIELDS = ['name', 'description', ...COLOURS, 'fontFamily', 'fontSize', 'logo', 'favicon', 'backgroundImage', 'isActive'];

const load = async (conn, id) => {
  const t = await conn('themes').where({ id }).first();
  if (!t) throw new HttpError(404, 'Theme not found');
  return t;
};
const save = (req, id) => db.transaction(async (trx) => {
  const before = id && await load(trx, id);
  const row = pick(req.body, FIELDS);
  if (!Object.keys(row).length) throw new HttpError(400, 'Nothing to update');
  // One theme is active at a time.
  if (row.is_active) await trx('themes').where({ is_active: true }).update({ is_active: false });
  const [after] = id ? await trx('themes').where({ id }).update(row).returning('*') : await trx('themes').insert({ ...row, created_by: req.user.id }).returning('*');
  await audit(trx, req.user, id ? 'theme.updated' : 'theme.created', 'theme', after.id, { before, after });
  return out(after);
});

export const createTheme = async (req, res) => res.status(201).json({ success: true, data: await save(req) });
export const updateTheme = async (req, res) => res.json({ success: true, data: await save(req, req.params.id) });
export const getThemes = async (req, res) => {
  const q = db('themes').select('*');
  if (req.query.isActive !== undefined) q.where({ is_active: req.query.isActive === 'true' });
  const { data, page, limit, total } = await paginate(q, req.query, [{ column: 'created_at', order: 'desc' }]);
  res.json({ success: true, data: outAll(data), meta: { page, limit, total } });
};
export const getThemeById = async (req, res) => res.json({ success: true, data: out(await load(db, req.params.id)) });
export const getActiveTheme = async (req, res) => {
  const t = await db('themes').where({ is_active: true }).first();
  if (!t) throw new HttpError(404, 'No active theme found');
  res.json({ success: true, data: out(t) });
};
export const deleteTheme = async (req, res) => {
  const t = await db.transaction(async (trx) => {
    const before = await load(trx, req.params.id);
    await trx('themes').where({ id: before.id }).del();
    await audit(trx, req.user, 'theme.deleted', 'theme', before.id, { before });
    return before;
  });
  res.json({ success: true, data: out(t), message: 'Theme deleted successfully' });
};
