// What the shared attempt engine in quiz.service.js asks about an online exam: may this student sit it now,
// until when, and a log of each step. Times come from the timetable, so a moved exam needs no second change.
import HttpError from '../utils/httpError.js';

export const logAttempt = (conn, attemptId, event, actor, details = null, clientAt = null) => conn('exam_attempt_events').insert({
  attempt_id: attemptId, event, details: details && JSON.stringify(details), by_user: actor?.id ?? null, ip: actor?.ip ?? null, user_agent: actor?.userAgent ?? null, client_at: clientAt,
});

export const examSitting = async (trx, actor, quizId) => {
  const x = await trx('exam_papers as p').join('exams as x', 'x.id', 'p.exam_id').join('exam_periods as ep', 'ep.id', 'x.period_id')
    .join('exam_candidates as k', 'k.exam_id', 'x.id').join('students as s', 's.id', 'k.student_id')
    .where({ 'p.quiz_id': quizId, 'p.status': 'approved', 'x.status': 'scheduled', 'ep.status': 'published', 's.person_id': actor.personId })
    .first('k.student_id', 'k.eligible', 'k.attendance', 'k.extra_minutes', 'x.starts_at', 'x.ends_at', 'p.attendance_required');
  if (!x) throw new HttpError(404, 'Exam not found');
  if (!x.eligible) throw new HttpError(403, 'You are not cleared to sit this exam. Speak to the examinations office');
  if (x.attendance === 'absent' || (x.attendance_required && !x.attendance)) throw new HttpError(409, 'Ask the invigilator to record that you are present, then start');
  return { studentId: x.student_id, opens: x.starts_at, closes: new Date(x.ends_at.getTime() + x.extra_minutes * 60_000), extra: x.extra_minutes };
};
