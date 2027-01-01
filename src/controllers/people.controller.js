import * as p from '../services/people.service.js';
import { outAll } from '../utils/rows.js';
import { deliver } from './auth.controller.js';

export const listStudents = async (req, res) => res.json(await p.listStudents(req.query));
export const getStudent = async (req, res) => res.json({ data: await p.getStudent(req.user, req.params.studentId) });
export const createStudent = async (req, res) => {
  const student = await p.getStudent(req.user, await p.createStudent(req.user, req.body));
  res.status(201).json({ statusCode: 201, message: 'Student created. A code to set a password has been sent by email', data: student });
  deliver();
};
export const listLecturers = async (req, res) => res.json(await p.listLecturers());
export const getLecturer = async (req, res) => res.json({ data: await p.getLecturer(req.params.lecturerId ?? req.params.id) });
export const createLecturer = async (req, res) => {
  const user = await p.getLecturer(await p.createLecturer(req.user, req.body));
  res.status(201).json({ statusCode: 201, message: 'Employee created. A code to set a password has been sent by email', data: user });
  deliver();
};
export const updateLecturer = async (req, res) => {
  await p.updateLecturer(req.user, req.params.lecturerId, req.body);
  res.json({ message: 'Lecturer profile updated successfully', data: await p.getLecturer(req.params.lecturerId) });
};

export const markStaffAttendance = async (req, res) => {
  const rows = await p.markStaffAttendance(req.user, req.body);
  res.status(201).json({ statusCode: 201, message: 'Employee attendance recorded successfully', count: rows.length, data: outAll(rows) });
};
export const staffAttendance = async (req, res) => {
  const rows = (await p.staffAttendance(req.user, req.query.lecturerId, req.query)).map((r) => ({ _id: r.id, lecturer: r.user_id, date: r.date, status: r.status }));
  res.json({ count: rows.length, attendances: rows });
};
export const staffAttendanceSummary = async (req, res) => {
  const rows = await p.staffAttendance(req.user, req.params.lecturerId);
  const count = (s) => rows.filter((r) => r.status === s).length;
  const present = count('present');
  res.json({
    lecturer: { _id: req.params.lecturerId }, totalDays: rows.length, present, absent: count('absent'), leave: count('leave'),
    percentage: rows.length ? Math.round((present / rows.length) * 10000) / 100 : 0,
  });
};

export const addSalary = async (req, res) =>
  res.status(201).json({ message: 'Salary record created successfully', data: await p.getSalary(await p.addSalary(req.user, req.body)) });
export const listSalaries = async (req, res) => {
  const { data, total, page, totalPages } = await p.listSalaries(req.query);
  res.json({ statusCode: 200, total, count: data.length, page, pages: totalPages, data });
};
export const getSalary = async (req, res) => res.json({ statusCode: 200, data: await p.getSalary(req.params.id) });
export const lecturerSalaries = async (req, res) => {
  const data = await p.salariesOf(req.user, req.params.lecturerId, req.query);
  res.json({ statusCode: 200, lecturer: data[0]?.lecturer ?? { _id: req.params.lecturerId }, count: data.length, data });
};
export const salarySummary = async (req, res) => res.json(await p.salarySummary(req.params.salaryMonth));
export const updateSalary = async (req, res) => {
  await p.updateSalary(req.user, req.params.id, req.body);
  res.json({ message: 'Salary record updated successfully', data: await p.getSalary(req.params.id) });
};
export const paySalary = async (req, res) => {
  await p.paySalary(req.user, req.params.id);
  res.json({ message: 'Salary marked as paid', data: await p.getSalary(req.params.id) });
};
export const cancelSalary = async (req, res) => {
  await p.cancelSalary(req.user, req.params.id);
  res.json({ message: 'Salary record cancelled' });
};
