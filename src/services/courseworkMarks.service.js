// Offers coursework to the gradebook, which reads it when a lecturer syncs a component. Late penalties,
// quiz attempt rules and excused absences are already settled in the coursework_marks view.
import { registerMarkSource } from './markSource.service.js';

const ITEMS = { assignment: ['assignments', 'total_marks'], quiz: ['quizzes', null], attendance: ['subjects', null] };
const marksOf = (conn, kind, id) => conn('coursework_marks').where({ kind, item_id: id });

for (const [kind, [table, total]] of Object.entries(ITEMS)) {
  registerMarkSource(kind, {
    describe: async (conn, id) => {
      const subjectId = table === 'subjects' ? 'x.id' : 'x.subject_id';
      const q = conn(`${table} as x`).join('subjects as s', 's.id', subjectId).leftJoin('course_offerings as o', 'o.id', 's.offering_id').where('x.id', id);
      if (table !== 'subjects') q.whereNull('x.cancelled_at');
      if (kind === 'quiz') q.where('x.purpose', 'class');
      const r = await q.first('x.*', 's.id as in_subject', 's.offering_id as in_offering', 'o.term_id as in_term');
      if (!r) return null;
      let outOf = total ? r[total] : 100;
      if (kind === 'quiz') {
        const marks = await conn('quiz_questions').where({ quiz_id: id }).orderBy('position').limit(r.questions_per_attempt ?? 500).pluck('marks');
        outOf = marks.reduce((a, b) => a + b, 0);
      }
      return { title: kind === 'attendance' ? 'Attendance' : r.title, subjectId: r.in_subject, offeringId: r.in_offering, termId: r.in_term, outOf };
    },
    // Work that is missing or not marked yet has no score, which is not the same as zero.
    marks: async (conn, id) => (await marksOf(conn, kind, id)).map((m) => ({ studentId: m.student_id, score: m.state === 'graded' ? m.score : null })),
  });
}
