import db from '../config/db.js';
import { out, outAll } from '../utils/rows.js';
import * as s from '../services/catalogue.service.js';

export const create = (type) => async (req, res) => res.status(201).json({ data: out(await s.createSimple(req.user, type, req.body)) });
export const update = (type) => async (req, res) => res.json({ data: out(await s.updateSimple(req.user, type, req.params.id, req.body)) });
export const list = (table, order) => async (req, res) => {
  const q = db(table).orderBy(order);
  if (req.query.status) q.where({ status: req.query.status });
  res.json({ data: outAll(await q) });
};

// Public: only what applicants may act on.
export const openIntakes = async (req, res) => {
  const rows = await db('intakes as i').join('programmes as p', 'p.id', 'i.programme_id').join('campuses as c', 'c.id', 'i.campus_id')
    .where({ 'i.status': 'open', 'p.status': 'active' }).where('i.applications_open_at', '<=', db.fn.now()).where('i.applications_close_at', '>', db.fn.now())
    .select('i.id', 'i.code', 'i.name', 'i.delivery_modes', 'i.applications_close_at', 'i.starts_on', 'i.application_fee', 'i.currency', 'i.programme_id',
      'p.name as programme_name', 'p.award_level', 'p.duration_text', 'p.entry_requirements_text', 'p.description', 'i.campus_id', 'c.name as campus_name')
    .orderBy(['p.name', 'i.starts_on']);
  res.json({ data: outAll(rows) });
};

const curriculum = ({ version, courses }) => ({ ...out(version), courses: outAll(courses) });
export const listCurricula = async (req, res) =>
  res.json({ data: outAll(await db('curriculum_versions').where({ programme_id: req.params.id }).orderBy('version', 'desc')) });
export const getCurriculum = async (req, res) => res.json({ data: curriculum(await s.getCurriculum(req.params.id)) });
export const createCurriculum = async (req, res) => res.status(201).json({ data: curriculum(await s.createCurriculum(req.user, req.params.id, req.body)) });
export const updateCurriculum = async (req, res) => res.json({ data: curriculum(await s.updateCurriculum(req.user, req.params.id, req.body)) });
export const submitCurriculum = async (req, res) =>
  res.status(202).json({ message: 'Sent for approval', data: out(await s.submitCurriculum(req.user, req.params.id, req.body.reason)) });

export const retireCurriculum = async (req, res) => {
  await s.retireCurriculum(req.user, req.params.id, req.body.reason);
  res.json({ message: 'Curriculum retired' });
};
export const requestActivation = async (req, res) =>
  res.status(202).json({ message: 'Sent for approval', data: out(await s.requestActivation(req.user, req.params.id, req.body.reason)) });

export const listTerms = async (req, res) => {
  const rows = await db('academic_terms as t').join('academic_years as y', 'y.id', 't.academic_year_id').orderBy('t.starts_on')
    .select('t.*', 'y.name as academic_year', 't.starts_on as start_date', 't.ends_on as end_date', db.raw('current_date BETWEEN t.starts_on AND t.ends_on AS is_current'));
  res.json({ data: outAll(rows) });
};
export const listIntakes = list('intakes', 'starts_on');
export const createIntake = async (req, res) => res.status(201).json({ data: out(await s.createIntake(req.user, req.body)) });
export const updateIntake = async (req, res) => res.json({ data: out(await s.updateIntake(req.user, req.params.id, req.body)) });
export const listCohorts = async (req, res) => res.json({ data: outAll(await db('cohorts').where({ intake_id: req.params.id }).orderBy('code')) });
export const createCohort = async (req, res) => res.status(201).json({ data: out(await s.createCohort(req.user, req.params.id, req.body)) });
export const listForms = list('application_forms', 'created_at');
export const saveForm = async (req, res) => res.status(201).json({ data: out(await s.saveForm(req.user, req.body)) });
export const createOffering = async (req, res) => res.status(201).json({ data: out(await s.createOffering(req.user, req.body)) });
