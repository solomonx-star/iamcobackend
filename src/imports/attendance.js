// Old registers, one row per student and day. They count in attendance percentages but raise no alerts and send no messages.
import HttpError from '../utils/httpError.js';
import { byKey, isDate, registerImport, studentsByNumber, USED } from './engine.js';

const STATUSES = ['present', 'absent', 'late', 'excused', 'online'];
const key = (...parts) => parts.join('|').toLowerCase();

registerImport('attendance', {
  manage: 'attendance.correct', approve: 'approve.import', max: 20_000,
  columns: {
    className: { required: true, help: 'The name of the class as set up here' },
    subjectCode: { help: 'The code or name of the subject in that class. Blank for a register of the whole class' },
    date: { required: true, help: 'YYYY-MM-DD. Keep all rows of one class and day in one file' },
    studentNumber: { required: true, help: 'The student number in this system' },
    status: { required: true, help: STATUSES.join(', ') },
    sourceReference: { help: 'Where the mark is in the old registers' },
  },
  context: async (conn, rows) => {
    const students = await studentsByNumber(conn, rows);
    const classes = byKey(await conn('class_groups').select('id', 'name'), (c) => c.name);
    const ids = [...new Set(rows.map((r) => classes.get(r.className.toLowerCase())?.id).filter(Boolean))];
    const subjects = new Map();
    for (const s of await conn('subjects').whereIn('class_id', ids).select('id', 'class_id', 'name', 'code')) for (const n of [s.name, s.code]) if (n) subjects.set(key(s.class_id, n), s);
    const members = [...await conn('class_members').whereIn('class_id', ids).select('class_id', 'student_id'),
      ...await conn('subject_learners as l').join('subjects as s', 's.id', 'l.subject_id').whereIn('s.class_id', ids).select('s.class_id', 'l.student_id')];
    const registers = await conn('attendance_registers').whereIn('class_id', ids).whereNull('session_id').select('class_id', 'subject_id', 'date');
    return { students, classes, subjects, members: new Set(members.map((m) => key(m.class_id, m.student_id))), registers: new Set(registers.map((g) => key(g.class_id, g.subject_id ?? '', g.date))) };
  },
  check: (ctx, r, { errors, warnings, once }) => {
    const student = ctx.students.get(r.studentNumber.toLowerCase());
    if (r.studentNumber && !student) errors.push(`student ${r.studentNumber} does not exist`);
    const group = ctx.classes.get(r.className.toLowerCase());
    if (r.className && !group) errors.push(`class ${r.className} does not exist`);
    const subject = group && r.subjectCode ? ctx.subjects.get(key(group.id, r.subjectCode)) : null;
    if (group && r.subjectCode && !subject) errors.push(`subject ${r.subjectCode} does not exist in this class`);
    if (r.date && !isDate(r.date)) errors.push('date must be a real date written YYYY-MM-DD');
    else if (r.date > new Date().toISOString().slice(0, 10)) errors.push('date cannot be in the future');
    const status = r.status.toLowerCase();
    if (r.status && !STATUSES.includes(status)) errors.push(`status must be one of ${STATUSES.join(', ')}`);
    once([group?.id ?? r.className, subject?.id ?? r.subjectCode, r.date, r.studentNumber]);
    if (group && ctx.registers.has(key(group.id, subject?.id ?? '', r.date))) errors.push('a register for this class and day is already saved');
    if (group && student && !ctx.members.has(key(group.id, student.id))) warnings.push('the student was never in this class');
    return { class_id: group?.id, subject_id: subject?.id ?? null, date: r.date, student_id: student?.id, status };
  },
  totals: (items) => ({
    rows: items.length, registers: new Set(items.map((i) => key(i.resolved.class_id, i.resolved.subject_id ?? '', i.resolved.date))).size, students: new Set(items.map((i) => i.resolved.student_id)).size,
    ...Object.fromEntries(STATUSES.map((s) => [s, items.filter((i) => i.resolved.status === s).length])),
  }),
  load: async (trx, actor, batch, items) => {
    const wanted = new Map(items.map((i) => [key(i.resolved.class_id, i.resolved.subject_id ?? '', i.resolved.date), i.resolved]));
    const saved = await trx.batchInsert('attendance_registers', [...wanted.values()].map((r) => ({ class_id: r.class_id, subject_id: r.subject_id, date: r.date, marked_by: batch.created_by, import_batch_id: batch.id })), 500).returning('*');
    const ids = new Map(saved.map((g) => [key(g.class_id, g.subject_id ?? '', g.date), g.id]));
    const registerOf = (i) => ids.get(key(i.resolved.class_id, i.resolved.subject_id ?? '', i.resolved.date));
    await trx.batchInsert('attendance_records', items.map((i) => ({ register_id: registerOf(i), student_id: i.resolved.student_id, status: i.resolved.status })), 1000);
    return items.map(registerOf);
  },
  undo: async (trx, actor, batch) => {
    const ids = await trx('attendance_registers').where({ import_batch_id: batch.id }).pluck('id');
    if (await trx('audit_events').where({ action: 'attendance.corrected' }).whereRaw('entity_id::text = ANY(?)', [ids]).first('id')) throw new HttpError(409, USED);
    await trx('attendance_records').whereIn('register_id', ids).del();
    await trx('attendance_registers').whereIn('id', ids).del();
  },
});
