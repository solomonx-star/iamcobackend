// Announcements, discussions, questions and polls inside a subject.
import db from '../config/db.js';
import HttpError from '../utils/httpError.js';
import { out, outAll, paginate, pick } from '../utils/rows.js';
import { audit } from './audit.service.js';
import { assertModule } from './coursePage.service.js';
import { enterAsLearner, enterAsTeacher, enterSubject, personName, tellLearners, tellTeachers, tellUser } from './subjectAccess.service.js';

const inGroup = (conn, groupId, studentId) => conn('work_group_members').where({ group_id: groupId, student_id: studentId ?? null }).first('student_id');
const loadTopic = async (conn, actor, id) => {
  const t = await conn('class_topics').where({ id }).first();
  const who = t && await enterSubject(conn, actor, t.subject_id);
  if (!t || (!who.reader && (t.hidden_at || (t.group_id && !(await inGroup(conn, t.group_id, who.studentId)))))) throw new HttpError(404, 'Topic not found');
  return { t, who };
};
const named = (q, alias) => q.join('users as u', 'u.id', `${alias}.author_id`).join('persons as p', 'p.id', 'u.person_id').select(`${alias}.*`, db.raw(`${personName()} as author_name`), 'u.portal_role as author_role');
const withAuthor = ({ author_id, author_name, author_role, client_ref, ...r }) => ({ ...out(r), author: { _id: author_id, fullName: author_name, role: author_role } });

export const listTopics = async (actor, subjectId, f) => {
  const { reader, studentId } = await enterSubject(db, actor, subjectId);
  const q = named(db('class_topics as t'), 't').where('t.subject_id', subjectId)
    .select(db.raw("(SELECT count(*) FROM class_posts x WHERE x.topic_id = t.id AND x.status = 'visible') AS posts"));
  if (f.kind) q.where('t.kind', f.kind);
  if (!reader) q.whereNull('t.hidden_at').where((w) => w.whereNull('t.group_id').orWhereIn('t.group_id', db('work_group_members').where({ student_id: studentId }).select('group_id')));
  const page = await paginate(q, f, [{ column: 't.is_pinned', order: 'desc' }, { column: 't.last_post_at', order: 'desc' }]);
  return { topics: page.data.map(withAuthor), pagination: page.pagination };
};
export const createTopic = (actor, subjectId, b) => db.transaction(async (trx) => {
  const { subject, teacher, studentId } = await enterSubject(trx, actor, subjectId);
  if (!teacher && (!studentId || b.kind === 'announcement')) throw new HttpError(403, 'Only a lecturer of this subject can do this');
  if (b.clientRef) {
    const before = await trx('class_topics').where({ author_id: actor.id, client_ref: b.clientRef }).first();
    if (before) return out(before);
  }
  if (b.groupId) {
    if (!(await trx('work_groups').where({ id: b.groupId, subject_id: subjectId }).first('id')) || (!teacher && !(await inGroup(trx, b.groupId, studentId)))) throw new HttpError(404, 'Group not found');
  }
  await assertModule(trx, subjectId, b.moduleId);
  const [t] = await trx('class_topics').insert({
    ...pick(b, ['kind', 'title', 'body', 'moduleId', 'groupId', 'clientRef', ...(teacher ? ['isPinned', 'isLocked', 'reviewPosts'] : [])]), subject_id: subjectId, author_id: actor.id,
  }).returning('*');
  await audit(trx, actor, `topic.${b.kind}_created`, 'class_topic', t.id);
  if (b.kind === 'announcement') await tellLearners(trx, subjectId, 'class_announcement', `${subject.name}: ${b.title}`, b.body);
  if (b.kind === 'question' && !teacher) await tellTeachers(trx, subjectId, 'class_question', `${subject.name}: new question`, b.title);
  return out(t);
});
export const moderateTopic = (actor, id, b) => db.transaction(async (trx) => {
  const { t } = await loadTopic(trx, actor, id);
  await enterAsTeacher(trx, actor, t.subject_id);
  const patch = pick(b, ['isPinned', 'isLocked', 'reviewPosts']);
  if (b.hidden === true) {
    if (!b.reason) throw new HttpError(400, 'Give a reason for hiding this');
    Object.assign(patch, { hidden_at: trx.fn.now(), hidden_reason: b.reason });
  } else if (b.hidden === false) Object.assign(patch, { hidden_at: null, hidden_reason: null });
  if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to update');
  const [row] = await trx('class_topics').where({ id }).update(patch).returning('*');
  await audit(trx, actor, 'topic.moderated', 'class_topic', id, { after: b });
  return out(row);
});

export const getTopic = async (actor, id, f) => {
  const { t, who } = await loadTopic(db, actor, id);
  const q = named(db('class_posts as x'), 'x').where('x.topic_id', id);
  if (!who.reader) q.where((w) => w.where('x.status', 'visible').orWhere((o) => o.where('x.author_id', actor.id).where('x.status', 'waiting')));
  const page = await paginate(q, f, ['x.created_at', 'x.id']);
  const reports = who.teacher ? await db('post_reports').whereIn('post_id', page.data.map((p) => p.id)) : [];
  const [full] = await named(db('class_topics as t'), 't').where('t.id', id);
  return {
    ...withAuthor(full), posts: page.data.map(({ moderated_by, moderation_note, ...p }) => ({
      ...withAuthor(p), isAnswer: p.id === t.answer_post_id, ...(who.reader ? { moderationNote: moderation_note } : {}), ...(who.teacher ? { reports: reports.filter((r) => r.post_id === p.id).map((r) => r.reason) } : {}),
    })), pagination: page.pagination,
  };
};
export const createPost = (actor, topicId, b) => db.transaction(async (trx) => {
  const { t, who } = await loadTopic(trx, actor, topicId);
  if (!who.teacher && !who.studentId) throw new HttpError(403, 'Only members of this subject can post');
  if (b.clientRef) {
    const before = await trx('class_posts').where({ author_id: actor.id, client_ref: b.clientRef }).first();
    if (before) return out(before);
  }
  if (!who.teacher && (t.is_locked || t.kind === 'announcement')) throw new HttpError(409, 'This topic is closed to replies');
  if (b.replyTo && !(await trx('class_posts').where({ id: b.replyTo, topic_id: topicId }).first('id'))) throw new HttpError(404, 'The post you are replying to was not found');
  const status = t.review_posts && !who.teacher ? 'waiting' : 'visible';
  const [p] = await trx('class_posts').insert({ ...pick(b, ['body', 'replyTo', 'clientRef']), topic_id: topicId, author_id: actor.id, status }).returning('*');
  if (status === 'visible') {
    await trx('class_topics').where({ id: topicId }).update({ last_post_at: trx.fn.now() });
    if (t.kind === 'question' && t.author_id !== actor.id) await tellUser(trx, t.author_id, 'class_reply', `Reply to: ${t.title}`, 'Someone replied to your question. Sign in to read it.');
  }
  return out(p);
});
const loadPost = async (conn, actor, id) => {
  const p = await conn('class_posts').where({ id }).first();
  if (!p) throw new HttpError(404, 'Post not found');
  const { t, who } = await loadTopic(conn, actor, p.topic_id);
  if (!who.reader && p.status !== 'visible' && p.author_id !== actor.id) throw new HttpError(404, 'Post not found');
  return { p, t, who };
};
export const editPost = (actor, id, { body }) => db.transaction(async (trx) => {
  const { p, t, who } = await loadPost(trx, actor, id);
  if (p.author_id !== actor.id) throw new HttpError(403, 'You can only edit your own posts');
  if (p.status === 'hidden' || (t.is_locked && !who.teacher)) throw new HttpError(409, 'This post can no longer be edited');
  const [row] = await trx('class_posts').where({ id }).update({ body, edited_at: trx.fn.now(), status: t.review_posts && !who.teacher ? 'waiting' : p.status }).returning('*');
  await audit(trx, actor, 'post.edited', 'class_post', id, { before: { body: p.body }, after: { body } });
  return out(row);
});
export const moderatePost = (actor, id, { status, reason }) => db.transaction(async (trx) => {
  const { p, t } = await loadPost(trx, actor, id);
  await enterAsTeacher(trx, actor, t.subject_id);
  if (status === 'hidden' && !reason) throw new HttpError(400, 'Give a reason for hiding this');
  await trx('class_posts').where({ id }).update({ status, moderated_by: actor.id, moderation_note: reason ?? null });
  if (status === 'visible') await trx('post_reports').where({ post_id: id }).del();
  if (status === 'hidden' && t.answer_post_id === id) await trx('class_topics').where({ id: t.id }).update({ answer_post_id: null });
  await audit(trx, actor, 'post.moderated', 'class_post', id, { before: { status: p.status }, after: { status, reason } });
});
export const reportPost = (actor, id, reason) => db.transaction(async (trx) => {
  const { t } = await loadPost(trx, actor, id);
  const added = await trx('post_reports').insert({ post_id: id, reported_by: actor.id, reason }).onConflict().ignore().returning('post_id');
  if (added.length) await tellTeachers(trx, t.subject_id, 'post_reported', `Post reported in: ${t.title}`, 'A post was reported. Please review it.');
});
// The person who asked, or a lecturer, picks the answer.
export const markAnswer = (actor, id) => db.transaction(async (trx) => {
  const { p, t, who } = await loadPost(trx, actor, id);
  if (t.kind !== 'question') throw new HttpError(409, 'Only a question can have an answer');
  if (!who.teacher && t.author_id !== actor.id) throw new HttpError(403, 'Only the person who asked or a lecturer can choose the answer');
  if (p.status !== 'visible') throw new HttpError(409, 'That post is not visible');
  await trx('class_topics').where({ id: t.id }).update({ answer_post_id: id });
  await audit(trx, actor, 'topic.answered', 'class_topic', t.id, { after: { postId: id } });
});

// ---- Polls. Nobody, lecturers included, sees who chose what. ----

const pollView = async (p, { studentId, reader }) => {
  const votes = await db('poll_votes').where({ poll_id: p.id });
  const mine = votes.find((v) => v.student_id === studentId);
  const closed = Boolean(p.closes_at && p.closes_at <= new Date());
  const show = reader || mine || closed;
  return { ...out(p), closed, votes: votes.length, myChoices: mine?.choices ?? null, results: show ? p.options.map((option, i) => ({ option, votes: votes.filter((v) => v.choices.includes(i)).length })) : null };
};
export const listPolls = async (actor, subjectId) => {
  const who = await enterSubject(db, actor, subjectId);
  return Promise.all((await db('polls').where({ subject_id: subjectId }).orderBy('created_at', 'desc')).map((p) => pollView(p, who)));
};
export const createPoll = (actor, subjectId, b) => db.transaction(async (trx) => {
  await enterAsTeacher(trx, actor, subjectId);
  if (b.closesAt && new Date(b.closesAt) <= new Date()) throw new HttpError(400, 'The closing time must be in the future');
  const [p] = await trx('polls').insert({ ...pick(b, ['question', 'options', 'allowsMany', 'closesAt']), subject_id: subjectId, created_by: actor.id }).returning('*');
  await audit(trx, actor, 'poll.created', 'poll', p.id);
  return out(p);
});
export const vote = async (actor, id, choices) => {
  const p = await db('polls').where({ id }).first();
  if (!p) throw new HttpError(404, 'Poll not found');
  const studentId = await enterAsLearner(db, actor, p.subject_id);
  if (p.closes_at && p.closes_at <= new Date()) throw new HttpError(409, 'This poll has closed');
  if (new Set(choices).size !== choices.length || choices.some((c) => c >= p.options.length) || (!p.allows_many && choices.length !== 1)) throw new HttpError(400, 'Choose from the options given');
  await db('poll_votes').insert({ poll_id: id, student_id: studentId, choices }).onConflict(['poll_id', 'student_id']).merge(['choices']);
  return pollView(p, { studentId });
};
export const closePoll = (actor, id) => db.transaction(async (trx) => {
  const p = await trx('polls').where({ id }).first();
  if (!p) throw new HttpError(404, 'Poll not found');
  await enterAsTeacher(trx, actor, p.subject_id);
  await trx('polls').where({ id }).update({ closes_at: new Date() });
  await audit(trx, actor, 'poll.closed', 'poll', id);
});
