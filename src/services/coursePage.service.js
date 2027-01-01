// Course pages: modules by week, and the material in them.
import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { out, pick } from '../utils/rows.js';
import { audit } from './audit.service.js';
import { enterAsTeacher, enterSubject } from './subjectAccess.service.js';
import { assertOwnFile } from './learningFile.service.js';

const MODULE = ['position', 'week', 'title', 'summary', 'releasesAt', 'needsPrevious', 'published'];
const MATERIAL = ['position', 'kind', 'title', 'body', 'url', 'fileId', 'releasesAt', 'isRequired', 'published'];

const loadModule = async (conn, id) => {
  const m = await conn('course_modules').where({ id }).whereNull('removed_at').first();
  if (!m) throw new HttpError(404, 'Module not found');
  return m;
};
// A module picked for an assignment or quiz must be in the same subject.
export const assertModule = async (conn, subjectId, moduleId) => {
  if (moduleId && (await loadModule(conn, moduleId)).subject_id !== subjectId) throw new HttpError(400, 'That module belongs to another subject');
};

export const saveModule = (actor, { subjectId, id }, body) => db.transaction(async (trx) => {
  const before = id && await loadModule(trx, id);
  await enterAsTeacher(trx, actor, before?.subject_id ?? subjectId);
  const patch = pick(body, MODULE);
  if (before && !Object.keys(patch).length) throw new HttpError(400, 'Nothing to update');
  if (!before && !patch.position) patch.position = ((await trx('course_modules').where({ subject_id: subjectId }).whereNull('removed_at').max({ n: 'position' }).first()).n ?? 0) + 1;
  const [row] = before ? await trx('course_modules').where({ id }).update(patch).returning('*') : await trx('course_modules').insert({ ...patch, subject_id: subjectId }).returning('*');
  await audit(trx, actor, `module.${before ? 'updated' : 'created'}`, 'course_module', row.id, { before, after: row });
  return out(row);
});
export const removeModule = (actor, id) => db.transaction(async (trx) => {
  await enterAsTeacher(trx, actor, (await loadModule(trx, id)).subject_id);
  await trx('course_modules').where({ id }).update({ removed_at: trx.fn.now() });
  await audit(trx, actor, 'module.removed', 'course_module', id);
});

const loadMaterial = async (conn, id) => {
  const m = await conn('materials as m').join('course_modules as c', 'c.id', 'm.module_id').where('m.id', id).whereNull('m.removed_at').whereNull('c.removed_at').first('m.*', 'c.subject_id');
  if (!m) throw new HttpError(404, 'Material not found');
  return m;
};
export const saveMaterial = (actor, { moduleId, id }, body) => db.transaction(async (trx) => {
  const before = id && await loadMaterial(trx, id);
  await enterAsTeacher(trx, actor, before?.subject_id ?? (await loadModule(trx, moduleId)).subject_id);
  const patch = pick(body, MATERIAL);
  if (before && !Object.keys(patch).length) throw new HttpError(400, 'Nothing to update');
  const after = { ...before, ...patch };
  if (!after.body && !after.url && !after.file_id) throw new HttpError(400, 'Add some text, a link or a file');
  if (patch.file_id && patch.file_id !== before?.file_id) await assertOwnFile(trx, actor, patch.file_id);
  if (!before && !patch.position) patch.position = ((await trx('materials').where({ module_id: moduleId }).whereNull('removed_at').max({ n: 'position' }).first()).n ?? 0) + 1;
  const [row] = before ? await trx('materials').where({ id }).update(patch).returning('*')
    : await trx('materials').insert({ ...patch, module_id: moduleId, created_by: actor.id }).returning('*');
  await audit(trx, actor, `material.${before ? 'updated' : 'created'}`, 'material', row.id, { after: { ...pick(body, MATERIAL), body: undefined } });
  return out(row);
});
export const removeMaterial = (actor, id) => db.transaction(async (trx) => {
  await enterAsTeacher(trx, actor, (await loadMaterial(trx, id)).subject_id);
  await trx('materials').where({ id }).update({ removed_at: trx.fn.now() });
  await audit(trx, actor, 'material.removed', 'material', id);
});

// The whole page without note text, so it stays small. Sizes and checksums let the app warn before a big download and skip files it has.
export const outline = async (conn, { subject, studentId, reader }) => {
  const modules = await conn('course_modules').where({ subject_id: subject.id }).whereNull('removed_at').orderBy(['position', 'created_at']).modify((q) => { if (!reader) q.where({ published: true }); });
  const materials = await conn('materials as m').leftJoin('files as f', 'f.id', 'm.file_id').whereIn('m.module_id', modules.map((m) => m.id)).whereNull('m.removed_at')
    .modify((q) => { if (!reader) q.where('m.published', true); }).orderBy(['m.position', 'm.created_at'])
    .select('m.id', 'm.module_id', 'm.kind', 'm.title', 'm.url', 'm.file_id', 'm.releases_at', 'm.is_required', 'm.published', 'm.position', 'm.updated_at',
      conn.raw('octet_length(m.body) AS text_bytes'), 'f.file_name', 'f.mime_type', 'f.size_bytes', 'f.sha256');
  const progress = studentId ? await conn('material_progress').where({ student_id: studentId }).whereIn('material_id', materials.map((m) => m.id)) : [];
  const now = new Date();
  let previousDone = true;
  return modules.map((m) => {
    const inside = materials.filter((x) => x.module_id === m.id);
    const finished = (x) => progress.some((p) => p.material_id === x.id && p.completed_at);
    const later = m.releases_at > now;
    const locked = !reader && (later || (m.needs_previous && !previousDone));
    const complete = !locked && inside.every((x) => !x.is_required || finished(x));
    previousDone = complete;
    return {
      ...out({ id: m.id, position: m.position, week: m.week, title: m.title, summary: m.summary, releases_at: m.releases_at, needs_previous: m.needs_previous, published: m.published }),
      locked, lockedBecause: locked ? (later ? 'not_released' : 'previous_module') : null, ...(studentId ? { complete } : {}),
      materials: locked ? [] : inside.map(({ module_id, url, file_id, releases_at, text_bytes, ...x }) => {
        const waiting = !reader && releases_at > now;
        return { ...out(x), releasesAt: releases_at, textBytes: text_bytes, locked: waiting, url: waiting ? null : url, fileId: waiting ? null : file_id,
          ...(studentId ? { opened: progress.some((p) => p.material_id === x.id), completed: finished(x) } : {}) };
      }),
    };
  });
};
export const coursePage = async (actor, subjectId) => {
  const who = await enterSubject(db, actor, subjectId);
  const { subject } = who;
  return { subject: { _id: subject.id, name: subject.name, code: subject.code, class: { _id: subject.class_id, name: subject.class_name } }, canEdit: who.teacher, modules: await outline(db, who) };
};

export const assertMaterialOpen = async (conn, actor, id) => {
  const m = await loadMaterial(conn, id);
  const who = await enterSubject(conn, actor, m.subject_id);
  if (!who.reader) {
    const found = (await outline(conn, who)).flatMap((x) => x.materials).find((x) => x.id === id);
    if (!found || found.locked) throw new HttpError(403, 'This material is not open yet');
  }
  return { m, who };
};
export const openMaterial = async (actor, id) => {
  const { m, who } = await assertMaterialOpen(db, actor, id);
  if (who.studentId) await db('material_progress').insert({ material_id: id, student_id: who.studentId }).onConflict().ignore();
  return out(m);
};
export const completeMaterial = async (actor, id, completed = true) => {
  const { who } = await assertMaterialOpen(db, actor, id);
  if (!who.studentId) throw new HttpError(403, 'Only students of this subject can do this');
  const completedAt = completed ? new Date() : null;
  await db('material_progress').insert({ material_id: id, student_id: who.studentId, completed_at: completedAt }).onConflict(['material_id', 'student_id']).merge(['completed_at']);
  return { completed };
};
