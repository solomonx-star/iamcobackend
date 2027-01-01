// Learning management: course pages, files, assignments, quizzes, discussion, groups, and the marks handed to the gradebook.
const SETTINGS = [
  ['learning.max_file_mb', 25, 'Largest learning file, in megabytes. Long videos should be links.'],
  ['learning.at_risk', { attendancePercentage: 75, averagePercentage: 50, overdueItems: 2, inactiveDays: 14 },
    'A learner is listed as at risk when any one of these is reached. Set a value to null to ignore it.'],
  ['learning.due_soon_hours', 48, 'Hours before a due date when learners who have not submitted are reminded.'],
  ['learning.originality_statement', 'This is my own work. I have acknowledged every source I used.', 'Statement learners accept when they submit work that needs one.'],
];

export const up = async (knex) => {
  await knex.raw(`
-- ---- Files sent in pieces, so a dropped connection loses one piece and not the whole file ----
CREATE TABLE file_uploads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  file_name text NOT NULL,
  size_bytes int NOT NULL CHECK (size_bytes > 0),
  chunk_size int NOT NULL CHECK (chunk_size > 0),
  sha256 char(64),
  file_id uuid REFERENCES files(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON file_uploads (created_at);
CREATE TABLE file_upload_chunks (
  upload_id uuid NOT NULL REFERENCES file_uploads(id) ON DELETE CASCADE,
  position int NOT NULL,
  content bytea NOT NULL,
  PRIMARY KEY (upload_id, position)
);

-- ---- Course pages ----
CREATE TABLE course_modules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_id uuid NOT NULL REFERENCES subjects(id),
  position int NOT NULL DEFAULT 1,
  week int CHECK (week > 0),
  title text NOT NULL,
  summary text,
  releases_at timestamptz,
  needs_previous boolean NOT NULL DEFAULT false,
  published boolean NOT NULL DEFAULT false,
  removed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON course_modules (subject_id, position);

CREATE TABLE materials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  module_id uuid NOT NULL REFERENCES course_modules(id),
  position int NOT NULL DEFAULT 1,
  kind text NOT NULL CHECK (kind IN ('note','slides','document','video','link','dataset','practical_file','reading')),
  title text NOT NULL,
  body text,
  url text,
  file_id uuid REFERENCES files(id),
  releases_at timestamptz,
  is_required boolean NOT NULL DEFAULT true,
  published boolean NOT NULL DEFAULT true,
  removed_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(body, url, file_id) > 0)
);
CREATE INDEX ON materials (module_id, position);

CREATE TABLE material_progress (
  material_id uuid NOT NULL REFERENCES materials(id),
  student_id uuid NOT NULL REFERENCES students(id),
  opened_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  PRIMARY KEY (material_id, student_id)
);
CREATE INDEX ON material_progress (student_id);

-- ---- Groups ----
CREATE TABLE work_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_id uuid NOT NULL REFERENCES subjects(id),
  name citext NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (subject_id, name),
  UNIQUE (id, subject_id)
);
CREATE TABLE work_group_members (
  group_id uuid NOT NULL,
  subject_id uuid NOT NULL,
  student_id uuid NOT NULL REFERENCES students(id),
  PRIMARY KEY (subject_id, student_id),
  FOREIGN KEY (group_id, subject_id) REFERENCES work_groups(id, subject_id) ON DELETE CASCADE
);
CREATE INDEX ON work_group_members (group_id);

-- ---- Assignments ----
ALTER TABLE assignments
  ADD COLUMN module_id uuid REFERENCES course_modules(id),
  ADD COLUMN file_id uuid REFERENCES files(id),
  ADD COLUMN opens_at timestamptz,
  ADD COLUMN accepts_until timestamptz,
  ADD COLUMN late_penalty_per_day numeric(5,2) NOT NULL DEFAULT 0 CHECK (late_penalty_per_day BETWEEN 0 AND 100),
  ADD COLUMN late_penalty_max numeric(5,2) NOT NULL DEFAULT 100 CHECK (late_penalty_max BETWEEN 0 AND 100),
  ADD COLUMN rubric jsonb CHECK (jsonb_typeof(rubric) = 'array'),
  ADD COLUMN max_submissions int CHECK (max_submissions > 0),
  ADD COLUMN is_group_work boolean NOT NULL DEFAULT false,
  ADD COLUMN needs_originality boolean NOT NULL DEFAULT false,
  ADD COLUMN hold_marks boolean NOT NULL DEFAULT false,
  ADD COLUMN marks_released_at timestamptz,
  ADD COLUMN reminded_at timestamptz,
  ADD COLUMN cancelled_at timestamptz,
  ADD CHECK (accepts_until >= due_date),
  ADD CHECK (opens_at < due_date);

ALTER TABLE submissions DROP CONSTRAINT submissions_check;
ALTER TABLE submissions
  ADD COLUMN file_id uuid REFERENCES files(id),
  ADD COLUMN group_id uuid REFERENCES work_groups(id) ON DELETE SET NULL,
  ADD COLUMN version int NOT NULL DEFAULT 1,
  ADD COLUMN client_ref uuid,
  ADD COLUMN originality_accepted_at timestamptz,
  ADD COLUMN raw_score numeric(6,2) CHECK (raw_score >= 0),
  ADD COLUMN penalty_percent numeric(5,2) NOT NULL DEFAULT 0 CHECK (penalty_percent BETWEEN 0 AND 100),
  ADD COLUMN rubric_scores jsonb,
  ADD COLUMN returned_at timestamptz,
  ADD COLUMN resubmit_by timestamptz,
  ADD CONSTRAINT submissions_check CHECK (num_nonnulls(file_url, content, file_id) > 0);
UPDATE submissions SET raw_score = score WHERE score IS NOT NULL;

-- What was handed in each time, kept for good.
CREATE TABLE submission_versions (
  submission_id uuid NOT NULL REFERENCES submissions(id),
  version int NOT NULL,
  submitted_by uuid REFERENCES users(id),
  submitted_at timestamptz NOT NULL,
  file_url text,
  file_id uuid REFERENCES files(id),
  content text,
  score numeric(6,2),
  feedback text,
  PRIMARY KEY (submission_id, version)
);
INSERT INTO submission_versions (submission_id, version, submitted_at, file_url, content, score, feedback)
  SELECT id, 1, submitted_at, file_url, content, score, feedback FROM submissions;

CREATE TABLE peer_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  submission_id uuid NOT NULL REFERENCES submissions(id),
  reviewer_id uuid NOT NULL REFERENCES students(id),
  due_at timestamptz NOT NULL,
  rating int CHECK (rating BETWEEN 1 AND 5),
  comments text,
  submitted_at timestamptz,
  hidden_at timestamptz,
  UNIQUE (submission_id, reviewer_id)
);
CREATE INDEX ON peer_reviews (reviewer_id);

-- ---- Question banks and quizzes ----
-- purpose keeps examination questions and papers apart. Class routes never show an 'exam' row.
CREATE TABLE question_banks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_id uuid NOT NULL REFERENCES subjects(id),
  purpose text NOT NULL DEFAULT 'class' CHECK (purpose IN ('class','exam')),
  title text NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON question_banks (subject_id);
CREATE TABLE bank_questions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bank_id uuid NOT NULL REFERENCES question_banks(id),
  type text NOT NULL CHECK (type IN ('multiple_choice','true_false','short_answer','essay','matching','file')),
  prompt text NOT NULL,
  content jsonb NOT NULL DEFAULT '{}',
  answer jsonb,
  explanation text,
  topic text,
  difficulty text CHECK (difficulty IN ('easy','medium','hard')),
  learning_outcome text,
  marks numeric(6,2) NOT NULL DEFAULT 1 CHECK (marks > 0),
  version int NOT NULL DEFAULT 1,
  retired_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON bank_questions (bank_id);
CREATE TABLE bank_question_versions (
  question_id uuid NOT NULL REFERENCES bank_questions(id),
  version int NOT NULL,
  snapshot jsonb NOT NULL,
  replaced_by uuid REFERENCES users(id),
  replaced_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (question_id, version)
);

CREATE TABLE quizzes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_id uuid NOT NULL REFERENCES subjects(id),
  purpose text NOT NULL DEFAULT 'class' CHECK (purpose IN ('class','exam')),
  module_id uuid REFERENCES course_modules(id),
  title text NOT NULL,
  instructions text,
  opens_at timestamptz,
  closes_at timestamptz NOT NULL,
  time_limit_minutes int CHECK (time_limit_minutes > 0),
  max_attempts int NOT NULL DEFAULT 1 CHECK (max_attempts > 0),
  attempt_policy text NOT NULL DEFAULT 'best' CHECK (attempt_policy IN ('best','latest','first')),
  shuffle_questions boolean NOT NULL DEFAULT true,
  shuffle_options boolean NOT NULL DEFAULT true,
  questions_per_attempt int CHECK (questions_per_attempt > 0),
  show_answers text NOT NULL DEFAULT 'after_close' CHECK (show_answers IN ('never','after_submit','after_close')),
  needs_originality boolean NOT NULL DEFAULT false,
  published_at timestamptz,
  reminded_at timestamptz,
  cancelled_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (opens_at IS NULL OR closes_at > opens_at)
);
CREATE INDEX ON quizzes (subject_id);
CREATE TABLE quiz_questions (
  quiz_id uuid NOT NULL REFERENCES quizzes(id),
  question_id uuid NOT NULL REFERENCES bank_questions(id),
  position int NOT NULL,
  marks numeric(6,2) NOT NULL CHECK (marks > 0),
  PRIMARY KEY (quiz_id, question_id)
);

-- paper is the exact set of questions this learner got, with answers, so later edits to a question change nothing.
CREATE TABLE quiz_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quiz_id uuid NOT NULL REFERENCES quizzes(id),
  student_id uuid NOT NULL REFERENCES students(id),
  number int NOT NULL,
  paper jsonb NOT NULL,
  max_score numeric(7,2) NOT NULL CHECK (max_score > 0),
  started_at timestamptz NOT NULL DEFAULT now(),
  ends_at timestamptz NOT NULL,
  originality_accepted_at timestamptz,
  submitted_at timestamptz,
  auto_submitted boolean NOT NULL DEFAULT false,
  score numeric(7,2),
  graded_by uuid REFERENCES users(id),
  graded_at timestamptz,
  feedback text,
  UNIQUE (quiz_id, student_id, number),
  CHECK (graded_at IS NULL OR (score IS NOT NULL AND submitted_at IS NOT NULL))
);
CREATE UNIQUE INDEX one_open_attempt ON quiz_attempts (quiz_id, student_id) WHERE submitted_at IS NULL;
CREATE INDEX ON quiz_attempts (student_id);
CREATE INDEX ON quiz_attempts (ends_at) WHERE submitted_at IS NULL;
CREATE TABLE quiz_answers (
  attempt_id uuid NOT NULL REFERENCES quiz_attempts(id),
  question_id uuid NOT NULL,
  response jsonb,
  file_id uuid REFERENCES files(id),
  saved_at timestamptz NOT NULL DEFAULT now(),
  score numeric(6,2) CHECK (score >= 0),
  feedback text,
  PRIMARY KEY (attempt_id, question_id)
);

-- Extra days or minutes for one learner on one piece of work.
CREATE TABLE work_extensions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id uuid NOT NULL REFERENCES students(id),
  assignment_id uuid REFERENCES assignments(id),
  quiz_id uuid REFERENCES quizzes(id),
  due_at timestamptz NOT NULL,
  extra_minutes int NOT NULL DEFAULT 0 CHECK (extra_minutes BETWEEN 0 AND 600),
  reason text NOT NULL,
  granted_by uuid NOT NULL REFERENCES users(id),
  granted_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(assignment_id, quiz_id) = 1),
  UNIQUE (assignment_id, student_id),
  UNIQUE (quiz_id, student_id)
);

-- A concern about one piece of work. Misconduct cases themselves belong to examinations.
CREATE TABLE integrity_flags (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_id uuid NOT NULL REFERENCES subjects(id),
  student_id uuid NOT NULL REFERENCES students(id),
  submission_id uuid REFERENCES submissions(id),
  attempt_id uuid REFERENCES quiz_attempts(id),
  concern text NOT NULL,
  similarity_percentage numeric(5,2) CHECK (similarity_percentage BETWEEN 0 AND 100),
  report_url text,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','cleared','referred')),
  outcome_note text,
  raised_by uuid NOT NULL REFERENCES users(id),
  raised_at timestamptz NOT NULL DEFAULT now(),
  closed_by uuid REFERENCES users(id),
  closed_at timestamptz,
  CHECK (num_nonnulls(submission_id, attempt_id) = 1)
);
CREATE INDEX ON integrity_flags (subject_id);

-- ---- Talking: announcements, discussions, questions and polls ----
CREATE TABLE class_topics (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_id uuid NOT NULL REFERENCES subjects(id),
  module_id uuid REFERENCES course_modules(id),
  group_id uuid REFERENCES work_groups(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('announcement','discussion','question')),
  title text NOT NULL,
  body text NOT NULL,
  author_id uuid NOT NULL REFERENCES users(id),
  client_ref uuid,
  is_pinned boolean NOT NULL DEFAULT false,
  is_locked boolean NOT NULL DEFAULT false,
  review_posts boolean NOT NULL DEFAULT false,
  answer_post_id uuid,
  hidden_at timestamptz,
  hidden_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_post_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (author_id, client_ref)
);
CREATE INDEX ON class_topics (subject_id, last_post_at DESC);
CREATE TABLE class_posts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  topic_id uuid NOT NULL REFERENCES class_topics(id) ON DELETE CASCADE,
  reply_to uuid REFERENCES class_posts(id),
  author_id uuid NOT NULL REFERENCES users(id),
  body text NOT NULL,
  client_ref uuid,
  status text NOT NULL DEFAULT 'visible' CHECK (status IN ('visible','waiting','hidden')),
  moderated_by uuid REFERENCES users(id),
  moderation_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  edited_at timestamptz,
  UNIQUE (author_id, client_ref)
);
CREATE INDEX ON class_posts (topic_id, created_at);
ALTER TABLE class_topics ADD FOREIGN KEY (answer_post_id) REFERENCES class_posts(id);
CREATE TABLE post_reports (
  post_id uuid NOT NULL REFERENCES class_posts(id) ON DELETE CASCADE,
  reported_by uuid NOT NULL REFERENCES users(id),
  reason text NOT NULL,
  reported_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (post_id, reported_by)
);

CREATE TABLE polls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_id uuid NOT NULL REFERENCES subjects(id),
  question text NOT NULL,
  options text[] NOT NULL CHECK (cardinality(options) BETWEEN 2 AND 10),
  allows_many boolean NOT NULL DEFAULT false,
  closes_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON polls (subject_id);
CREATE TABLE poll_votes (
  poll_id uuid NOT NULL REFERENCES polls(id),
  student_id uuid NOT NULL REFERENCES students(id),
  choices int[] NOT NULL,
  PRIMARY KEY (poll_id, student_id)
);

-- Each learner is told once that a piece of work is overdue.
CREATE TABLE overdue_notices (
  student_id uuid NOT NULL REFERENCES students(id),
  item_id uuid NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (student_id, item_id)
);

-- ---- What the gradebook reads ----
-- One row per learner and piece of work, after late penalties and the quiz attempt rule.
CREATE VIEW coursework_marks AS
  SELECT a.subject_id, 'assignment'::text AS kind, a.id AS item_id, a.title, l.student_id, x.score, a.total_marks AS max_score,
         CASE WHEN x.graded_at IS NOT NULL THEN 'graded' WHEN x.id IS NOT NULL AND x.returned_at IS NULL THEN 'to_grade' ELSE 'not_submitted' END AS state,
         x.graded_by, x.graded_at, coalesce(e.due_at, a.due_date) AS due_at
    FROM assignments a JOIN subject_learners l ON l.subject_id = a.subject_id
    LEFT JOIN submissions x ON x.assignment_id = a.id AND x.student_id = l.student_id
    LEFT JOIN work_extensions e ON e.assignment_id = a.id AND e.student_id = l.student_id
   WHERE a.cancelled_at IS NULL
  UNION ALL
  SELECT q.subject_id, 'quiz', q.id, q.title, l.student_id, t.score, coalesce(t.max_score, p.max_score),
         CASE WHEN t.graded_at IS NOT NULL THEN 'graded' WHEN t.id IS NOT NULL THEN 'to_grade' ELSE 'not_submitted' END,
         t.graded_by, t.graded_at, coalesce(e.due_at, q.closes_at)
    FROM quizzes q JOIN subject_learners l ON l.subject_id = q.subject_id
    LEFT JOIN work_extensions e ON e.quiz_id = q.id AND e.student_id = l.student_id
    -- Every attempt must be marked before the best one is known.
    LEFT JOIN LATERAL (
      SELECT z.* FROM quiz_attempts z WHERE z.quiz_id = q.id AND z.student_id = l.student_id AND z.submitted_at IS NOT NULL
       ORDER BY CASE WHEN q.attempt_policy = 'best' THEN (z.graded_at IS NULL)::int END DESC,
                CASE WHEN q.attempt_policy = 'best' THEN z.score / z.max_score END DESC NULLS LAST,
                CASE WHEN q.attempt_policy = 'first' THEN z.number ELSE -z.number END LIMIT 1) t ON true
    LEFT JOIN LATERAL (SELECT sum(marks) AS max_score FROM (SELECT marks FROM quiz_questions WHERE quiz_id = q.id ORDER BY position LIMIT q.questions_per_attempt) m) p ON true
   WHERE q.purpose = 'class' AND q.published_at IS NOT NULL AND q.cancelled_at IS NULL
  UNION ALL
  SELECT l.subject_id, 'attendance', l.subject_id, 'Attendance', l.student_id, round(100.0 * n.attended / nullif(n.counted, 0), 2), 100,
         CASE WHEN n.counted > 0 THEN 'graded' ELSE 'not_submitted' END, NULL, NULL, NULL
    FROM subject_learners l
    CROSS JOIN LATERAL (
      SELECT count(*) FILTER (WHERE r.status <> 'excused') AS counted, count(*) FILTER (WHERE r.status IN ('present','late','online')) AS attended
        FROM attendance_registers g JOIN attendance_records r ON r.register_id = g.id
       WHERE g.subject_id = l.subject_id AND r.student_id = l.student_id) n;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['course_modules','materials','bank_questions','quizzes'] LOOP
    EXECUTE format('CREATE TRIGGER touch BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['submissions','submission_versions','quiz_attempts','quiz_answers','integrity_flags'] LOOP
    EXECUTE format('CREATE TRIGGER no_delete BEFORE DELETE ON %I FOR EACH ROW EXECUTE FUNCTION forbid_delete()', t);
  END LOOP;
END $$;
`);
  await knex('settings').insert(SETTINGS.map(([key, value, description]) => ({ key, value: JSON.stringify(value), description })));
};

export const down = async (knex) => {
  await knex('settings').whereIn('key', SETTINGS.map(([k]) => k)).del();
  await knex.raw(`
DROP VIEW coursework_marks;
ALTER TABLE class_topics DROP COLUMN answer_post_id;
DROP TABLE overdue_notices, poll_votes, polls, post_reports, class_posts, class_topics, integrity_flags, work_extensions, quiz_answers, quiz_attempts,
  quiz_questions, quizzes, bank_question_versions, bank_questions, question_banks, peer_reviews, submission_versions;
DROP TRIGGER no_delete ON submissions;
ALTER TABLE submissions DROP CONSTRAINT submissions_check;
UPDATE submissions SET content = '[file]' WHERE file_url IS NULL AND content IS NULL;
ALTER TABLE submissions DROP COLUMN file_id, DROP COLUMN group_id, DROP COLUMN version, DROP COLUMN client_ref, DROP COLUMN originality_accepted_at,
  DROP COLUMN raw_score, DROP COLUMN penalty_percent, DROP COLUMN rubric_scores, DROP COLUMN returned_at, DROP COLUMN resubmit_by,
  ADD CONSTRAINT submissions_check CHECK (file_url IS NOT NULL OR content IS NOT NULL);
ALTER TABLE assignments DROP COLUMN module_id, DROP COLUMN file_id, DROP COLUMN opens_at, DROP COLUMN accepts_until, DROP COLUMN late_penalty_per_day,
  DROP COLUMN late_penalty_max, DROP COLUMN rubric, DROP COLUMN max_submissions, DROP COLUMN is_group_work, DROP COLUMN needs_originality,
  DROP COLUMN hold_marks, DROP COLUMN marks_released_at, DROP COLUMN reminded_at, DROP COLUMN cancelled_at;
DROP TABLE work_group_members, work_groups, material_progress, materials, course_modules, file_upload_chunks, file_uploads;
`);
};
