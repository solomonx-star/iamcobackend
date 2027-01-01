import { ownStudent } from '../services/people.service.js';
import * as work from '../services/assignment.service.js';
import * as attendance from '../services/attendance.service.js';
import * as t from '../services/teaching.service.js';
import { out } from '../utils/rows.js';
import { deliver } from './auth.controller.js';

// The template answered lists as plain arrays, and the front end still reads them that way.
const list = (fn) => async (req, res) => res.json(await fn(req));
const mine = (fn) => async (req, res) => res.json(await fn((await ownStudent(req.user)).id, req));

// Classes
export const listClasses = list((r) => t.listClasses(r.user));
export const classesWithSubjects = async (req, res) => {
  const classes = await t.listClasses(req.user);
  res.json({ statusCode: 200, count: classes.length, classes });
};
export const lecturerClasses = list((r) => t.lecturerClasses(r.params.lecturerId ?? r.user.id));
export const studentClasses = list((r) => t.studentClasses(r.params.studentId));
export const myClasses = mine((id) => t.studentClasses(id));
export const getClass = async (req, res) => res.json({ data: await t.getClass(req.user, req.params.id) });
export const classStudents = async (req, res) => {
  const r = await t.classStudents(req.user, req.params.classId);
  res.json({ statusCode: 200, class: r.class, count: r.students.length, students: r.students, data: r.students });
};
const changedClass = (fn, status, message) => async (req, res) => {
  const id = (await fn(req)) ?? req.body.classId ?? req.params.id;
  const data = await t.getClass(req.user, id);
  res.status(status).json({ message, data, class: data });
};
export const createClass = changedClass((r) => t.createClass(r.user, r.body), 201, 'Class created successfully');
export const updateClass = changedClass((r) => t.updateClass(r.user, r.params.id, r.body), 200, 'Class updated successfully');
export const assignClassLecturer = changedClass((r) => t.updateClass(r.user, r.body.classId, { lecturerId: r.body.lecturerId }), 200, 'Lecturer assigned to class successfully');
export const addStudent = changedClass((r) => t.addStudent(r.user, r.body), 200, 'Student added to class');
export const removeStudent = changedClass((r) => t.removeStudent(r.user, r.body), 200, 'Student removed from class');

// Subjects
export const listSubjects = list((r) => t.listSubjects(r.user));
export const lecturerSubjects = list((r) => t.lecturerSubjects(r.user.id));
export const studentSubjects = mine((id) => t.studentSubjects(id));
export const getSubject = async (req, res) => res.json({ data: await t.getSubject(req.user, req.params.id) });
export const createSubject = async (req, res) => {
  const data = await t.createSubject(req.user, req.body);
  res.status(201).json({ statusCode: 201, message: 'Subject assigned to class successfully', data, subject: data });
};
export const assignSubjectLecturer = async (req, res) => {
  const data = await t.assignSubjectLecturer(req.user, req.body);
  res.json({ message: 'Lecturer assigned to subject successfully', data, subject: data });
};

// Attendance
export const markAttendance = async (req, res) => res.status(201).json({ message: 'Attendance recorded successfully', data: await attendance.markAttendance(req.user, req.body) });
export const correctAttendance = async (req, res) => {
  await attendance.correctAttendance(req.user, req.params.registerId, req.body);
  res.json({ message: 'Attendance corrected' });
};
export const registers = list((r) => attendance.registers(r.user, r.query));
export const myAttendance = mine((id) => attendance.myAttendance(id));
export const myAttendanceSummary = mine((id) => attendance.myAttendanceSummary(id));
export const studentAttendance = list((r) => attendance.studentAttendance(r.user, r.params.studentId));
export const eligibility = mine((id, r) => attendance.eligibility(id, r.params.id));
export const attendanceAnalytics = list((r) => attendance.attendanceAnalytics(r.user, r.params));
export const classReport = list((r) => attendance.classReport(r.user, r.query));

// Assignments and submissions
export const createAssignment = async (req, res) => {
  const data = await work.createAssignment(req.user, req.body);
  res.status(201).json({ message: 'Assignment created successfully', data, assignment: data });
};
export const allAssignments = list((r) => work.allAssignments(r.user));
export const myAssignments = list((r) => work.myAssignments(r.user));
export const subjectAssignments = list((r) => work.assignmentsOfSubject(r.user, r.params.subjectId));
export const classAssignments = list((r) => work.assignmentsOfClass(r.user, r.params.classId));
export const getAssignment = async (req, res) => res.json({ data: await work.getAssignment(req.user, req.params.id) });
const submission = (fn, status, message) => async (req, res) => {
  const data = await fn(req);
  res.status(status).json({ message, data, submission: data });
};
export const submitAssignment = submission((r) => work.submitAssignment(r.user, r.body), 201, 'Assignment submitted successfully');
export const resubmit = submission((r) => work.resubmit(r.user, r.params.submissionId, r.body), 200, 'Assignment resubmitted');
export const gradeSubmission = submission((r) => work.gradeSubmission(r.user, r.params.submissionId, r.body), 200, 'Submission graded');
export const submissionsFor = list((r) => work.submissionsFor(r.user, r.params.assignmentId));
export const mySubmissions = mine((id) => work.mySubmissions(id));

// Results
export const assignMarks = async (req, res) => {
  const data = await t.assignMarks(req.user, req.body);
  res.json({ statusCode: 200, message: 'Marks saved. They are visible to the student once published', data, result: data });
};
export const results = list((r) => t.resultsOf(r.user, { ...r.params, termId: r.query.termId }));
export const myResults = mine((id, r) => t.myResults(id, r.query));
export const publishStatus = list((r) => t.publishStatus(r.user, r.query));
export const publishResults = async (req, res) => {
  const count = await t.publishResults(req.user, req.body);
  res.json({ message: `${count} results published`, count });
  deliver();
};
export const requestResultChange = async (req, res) =>
  res.status(202).json({ message: 'Sent for approval', data: out(await t.requestResultChange(req.user, req.params.id, req.body)) });
