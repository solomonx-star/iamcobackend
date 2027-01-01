import { publishClass } from '../services/gradebook.service.js';
import { ownStudent } from '../services/people.service.js';
import * as s from '../services/result.service.js';
import { out } from '../utils/rows.js';
import { deliver } from './auth.controller.js';

export const assignMarks = async (req, res) => {
  const data = await s.assignMarks(req.user, req.body);
  res.json({ statusCode: 200, message: 'Marks saved. They are visible to the student once published', data, result: data });
};
export const results = async (req, res) => res.json(await s.resultsOf(req.user, { ...req.params, termId: req.query.termId }));
export const myResults = async (req, res) => res.json(await s.myResults((await ownStudent(req.user)).id, req.query));
export const publishStatus = async (req, res) => res.json(await s.publishStatus(req.user, req.query));
export const publishResults = async (req, res) => {
  const { count, waiting } = await publishClass(req.user, req.body);
  res.json({ message: `${count} results published`, count, waiting });
  deliver();
};
export const requestResultChange = async (req, res) =>
  res.status(202).json({ message: 'Sent for approval', data: out(await s.requestResultChange(req.user, req.params.id, req.body)) });
