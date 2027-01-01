# Exams, results and academic records API

Base path `/api/v1/academics`. Send `Authorization: Bearer <token>` everywhere except `GET /verify/:token`.

- Success: `{ data }` or `{ message }`. `202` means sent for approval, and `data.id` is the approval. Someone else decides it at `POST /api/v1/approvals/:id/decision`.
- Errors: `{ message, errors? }`. `errors` lists every problem, such as each missing mark, so show the list and not just the message.
- `409` means the step is out of order, and `403` that this person may not do it. Show buttons from `permissions` in `GET /auth/me`.
- All ids are UUIDs, percentages run from 0 to 100, and times are ISO 8601.

## 1. Grading policies

One College-wide policy, and optionally one per programme, which wins. The one installed at first is a **placeholder, not College policy**. It shows `provisional: true`, and transcripts and certificates are refused until management approves a real one.

| Method and path | Who | What |
|---|---|---|
| `GET /policies?status&programmeId` | Anyone signed in | Policies, active first |
| `POST /policies` | `grading_policy.manage` | Create a draft |
| `PATCH /policies/:id` | `grading_policy.manage` | Edit a draft |
| `POST /policies/:id/submit` `{ reason }` | `grading_policy.manage` | Send for approval. Once approved it replaces the current one |

```json
{
  "name": "College policy 2027", "programmeId": null, "passMark": 40, "decimals": 2, "rounding": "half_up",
  "bands": [{ "min": 70, "grade": "A", "point": 4 }, { "min": 40, "grade": "D", "point": 1 }, { "min": 0, "grade": "F", "point": 0 }],
  "rules": {
    "averageBasis": "gpa", "attemptUsed": "best", "probationBelow": 1, "maxFailedForResit": 3, "maxFailedToProceed": 1,
    "resitMaxAttempts": 2, "resitMarkCap": 40, "appealDays": 14,
    "classifications": [{ "min": 3.5, "name": "Distinction" }, { "min": 0, "name": "Pass" }]
  }
}
```

| Rule | Meaning |
|---|---|
| `averageBasis` | `gpa` or `percent`. `probationBelow` and `classifications` are on this scale |
| `attemptUsed` | `best` or `latest` attempt counts in averages |
| `maxFailedForResit` | Up to this many failed courses, the board is offered "resit" |
| `maxFailedToProceed` | With no resit left, up to this many may be carried |
| `resitMaxAttempts` | Attempts in total, counting the first |
| `resitMarkCap` | Highest percentage a resit can give, or `null` |
| `appealDays` | Days a student has to appeal after release |

Averages are weighted by credits. Subjects not linked to a course offering have no credits and count equally.
Open gradebooks move to a new policy. Submitted ones keep the policy they were marked under.

## 2. Gradebooks

One per subject and term, plus one per resit. Status: `open` → `submitted` → `moderated` → `approved` → `released`.

| Method and path | Who | What |
|---|---|---|
| `GET /gradebooks?classId&subjectId&termId&status&kind&mine=true` | Lecturers see their own; staff by permission | List |
| `POST /gradebooks` `{ subjectId, termId?, components? , copyFromId? }` | The subject's lecturers, `results.enter` or `assessments.manage` | Create. `copyFromId` copies another plan |
| `GET /gradebooks/:id` | As above | Plan, students, marks, totals, statistics and history |
| `PUT /gradebooks/:id/plan` `{ components }` | Lecturers, `assessments.manage` | Replace the plan. Send each existing component's `id` to keep its marks |
| `PUT /gradebooks/:id/marker` `{ markerId }` | `assessments.manage` | Choose who marks |
| `PUT /gradebooks/:id/marks` `{ marks: [{ componentId, studentId, score?, state?, note? }] }` | Markers | Save any number of marks. Safe to repeat |
| `POST /gradebooks/:id/sync` `{ missingAsZero? }` | Markers | Copy in linked coursework and exam absences |
| `POST /gradebooks/:id/submit` `{ note? }` | Markers | Syncs, checks nothing is missing, then locks |
| `POST /gradebooks/:id/moderation` `{ accept, note }` | `results.moderate`, not a marker | Accept, or return to the marker |
| `POST /gradebooks/:id/approval` `{ approve, note? }` | `results.approve`, not a marker or the moderator | Approve, or return |
| `POST /gradebooks/release` `{ gradebookIds }` | `results.publish`, not a marker | Release to students, all or none |
| `POST /gradebooks/:id/change-requests` | Markers | After submission: `{ studentId, marks, reason, evidence }`, or multipart with `file` and `marks` as a JSON string |
| `GET /change-requests/:approvalId/evidence` | The requester and approvers | The evidence file |
| `POST /gradebooks/:id/resits` `{ studentIds?, components? }` | `assessments.manage` | Open a resit. Without `studentIds` it takes everyone who failed and has attempts left |
| `POST /results/:id/withhold` or `/restore` `{ reason }` | `results.withhold` | Hide or show one student's result |

A component: `{ "title": "Assignments", "kind": "assignment", "weight": 40, "maxMarks": 100, "minPercent": null, "bestOf": 2, "sources": [{ "type": "assignment", "id": "…" }] }`

- `kind`: `quiz` `assignment` `practical` `project` `midterm` `final_exam` `presentation` `attendance` `other`. Weights must add up to 100.
- `minPercent`: a component that must be passed for the subject to be passed.
- `sources`: coursework to read marks from, averaged by percentage. `bestOf` keeps the best few. Types are `assignment`, `attendance` (the id is the subject's) and, once the teaching module is merged, `quiz`.
- `state`: `marked` (needs `score`), `absent` (counts as zero) or `excused` (its weight moves to the other components; needs `note` and `assessments.manage`).
- A mark typed by hand is never overwritten by a sync.
- Setting `results.separate_approver` to `false` lets the moderator also approve.

The template's paths still work. `/admin/result/assign-marks` starts a one-component gradebook by itself. `/admin/results/publish` releases whatever is approved in the class and lists the rest in `waiting`. Students read `/student/my-results`; a result on hold has `withheld: true` and no marks.

## 3. Exams

| Method and path | Who | What |
|---|---|---|
| `GET /exam-periods`, `POST /exam-periods` `{ name, termId?, campusId? }` | Staff; `exams.manage` | Timetables |
| `GET /exam-periods/:id` | Staff | Its exams, and `problems` still to fix |
| `POST /exam-periods/:id/exams` `{ gradebookId, componentId?, title?, startsAt, endsAt, instructions? }` | `exams.manage` | Add an exam. Candidates are listed at once |
| `POST /exam-periods/:id/publish` | `exams.manage` | Refused while any problem remains. Tells candidates |
| `GET /exams/:id` | `exams.read`; invigilators see their own room | Rooms, invigilators, candidates |
| `PATCH /exams/:id`, `POST /exams/:id/cancel` `{ reason }` | `exams.manage` | Change or cancel. Candidates are told if it is published |
| `PUT /exams/:id/sittings` `{ sittings: [{ roomId, capacity?, invigilators: [{ userId, lead? }] }] }` | `exams.manage` | Book rooms. Replaces the previous list |
| `POST /exams/:id/candidates/refresh` | `exams.manage` | Follow changes to the class list |
| `PATCH /exams/:id/candidates/:studentId` | `exams.manage` | `arrangements`, `extraMinutes`, `eligible` with `eligibilityNote`, or `sittingId` with `seat` |
| `POST /exams/:id/seating` | `exams.manage` | Seat everyone who has no seat, by student number |
| `POST /exams/:id/attendance` `{ records: [{ studentId, attendance }] }` | Invigilators, from an hour before | `present` `late` `absent` |
| `GET, POST /exams/:id/incidents` `{ kind, description, studentId?, occurredAt? }` | Invigilators, `exams.manage` | Kinds: `misconduct` `illness` `disruption` `late_arrival` `paper_error` `other` |
| `GET /exams/mine` | Students | Own timetable, room, seat and arrangements |
| `GET /exams/invigilating` | Staff | Own duties |

Problems checked: no candidates, no seat, no invigilator, and students or invigilators in two places at once, counting extra time. A student below `attendance.exam_threshold` starts as not eligible, and staff can override that with a note. Exams at exactly the same hours can share a room while seats last.

### Online exams

An exam can be sat online when it has a paper. The order is: appoint setters, write questions, build the paper, submit it, have someone else approve it, sit it, mark it, then sync the gradebook.

Secrecy: only a bank's current setters can read its questions. Everyone else gets `404`, including subject lecturers and the staff who appointed the setters. A moderator can read a paper once it is submitted, unless they have ever been a setter of a bank it uses. Every reading is audited, and the audit trail never holds question text.

| Method and path | Who | What |
|---|---|---|
| `GET /exam-banks?subjectId=` | Setters, `exam_papers.manage` | Banks, setters, question count, `canReadQuestions` |
| `POST /exam-banks` `{ subjectId, title, setterIds }` | `exam_papers.manage` | Setters must be active staff who do not study the subject |
| `PUT /exam-banks/:id/setters` `{ userIds }` | `exam_papers.manage` | Replaces the list |
| `GET, POST /exam-banks/:id/questions` | Setters | Same question format as class banks in [TEACHING_API.md](TEACHING_API.md). Filters: `topic` `type` `difficulty` `learningOutcome` |
| `PATCH, DELETE /exam-questions/:id`, `GET /exam-questions/:id/history` | Setters | Each change keeps the old version. `409` while the question is on a submitted or approved paper |
| `POST /exam-banks/:id/open-to-class` | `exam_papers.manage` | After every exam that uses it is over, gives the whole bank to the subject's lecturers. Cannot be undone |
| `POST /exams/:id/paper`, `PATCH /exam-papers/:id` | Setters, `exam_papers.manage` | `instructions` `timeLimitMinutes` `questionsPerAttempt` (random draw) `shuffleQuestions` `shuffleOptions` `needsOriginality` `attendanceRequired` (default true). `GET /exams/:id` gives `paperId` and `paperStatus` |
| `GET /exam-papers/:id` | Setters, moderators, `exam_papers.manage` | `questions` is present only when `canReadQuestions` is true |
| `PUT /exam-papers/:id/questions` `{ questions: [{ questionId, marks? }] }` | Setters | In this order. Replaces the previous list |
| `POST /exam-papers/:id/submit` | Setters | The exam needs a `componentId` and must not have started |
| `POST /exam-papers/:id/moderation` `{ accept, note }` | `exam_papers.moderate` | Approves, or returns it to draft |
| `POST /exam-papers/:id/withdraw` `{ reason }` | `exam_papers.manage`; setters before approval | Back to draft, before the exam starts |
| `POST /exam-papers/:id/extra-time` `{ minutes, reason, studentIds?, reopen? }` | `exams.manage` | Without `studentIds`, everyone gets the time. `reopen: true` opens handed-in attempts again for that many minutes, until marking starts |
| `GET /exam-papers/:id/scripts` | `exams.read`, `exams.manage`, invigilators (own room), markers | Live progress for staff. Markers get script numbers without names, once the exam is over |
| `GET /exam-scripts/:id`, `GET /exam-scripts/:id/files/:fileId` | Markers | Answers, and files handed in |
| `PUT /exam-scripts/:id/marks` `{ marks: [{ questionId, score, feedback? }], feedback? }` | Markers | Written answers need a mark. Automatic marks can be corrected. Closed once the gradebook is submitted |
| `GET /exam-scripts/:id/log` | `exams.read`, `exams.manage` | Start, resume, each save, hand-in, added time and marking, with time, address and device |
| `POST /exam-scripts/:id/events` `{ events: [{ event, at? }] }` | The student | `left_page` `returned` `connection_lost` `connection_restored`. Hints from the device, not proof |

**Student screen.** `GET /exams/mine` has `online` once the paper is approved: `{ quizId, instructions, timeLimitMinutes, attendanceRequired, originalityStatement, attempt }`. Then use the quiz calls in [TEACHING_API.md](TEACHING_API.md): `POST /learning/quizzes/:quizId/attempts` to start or resume, `PUT /learning/attempts/:id/answers` to save, `POST /learning/attempts/:id/submit`. The attempt id is also the script id here. Starting is refused outside exam time, for a student not cleared to sit, and until the invigilator records them as present (unless `attendanceRequired` is false). Changing the exam's hours or a student's `extraMinutes` needs no change to the paper.

**Marks.** An approved paper is linked to its component in the assessment plan. Students see nothing until the gradebook is moderated, approved and released. Keep the `exam` entry in `sources` when saving the plan.

Every exam on the timetable needs a room, including one sat online. Device lockdown, cameras and identity checks are not part of this.

## 4. Board of Examiners and progress

| Method and path | Who | What |
|---|---|---|
| `GET /boards`, `GET /boards/:id` | `boards.read` | Meetings and decisions |
| `POST /boards` `{ title, programmeId, campusId?, cohortId?, termId?, endsStage?, heldOn?, members? }` | `boards.manage` | Create, with a suggested decision for each active student |
| `PATCH /boards/:id` `{ title, heldOn, minutes, members: [{ name, role }] }` | `boards.manage` | Record the meeting |
| `POST /boards/:id/refresh` | `boards.manage` | Recalculate, keeping decisions made by hand |
| `PUT /boards/:id/decisions/:enrolmentId` `{ decision, reason? }` | `boards.manage` | A reason is needed when it differs from `suggested` |
| `POST /boards/:id/confirm` | `boards.confirm`, not who prepared it | Final. Tells students |
| `GET /progress/mine`, `GET /progress/:studentId` | Students; staff | Stage, averages, results by term, decisions |

Decisions: `proceed` `proceed_with_carry` `probation` `resit` `repeat` `pending` `withdraw` `complete`. When `endsStage` is true the first three move the student up a stage. `complete` and `withdraw` raise an enrolment change, which the registry still has to approve.

## 5. Appeals, misconduct and special consideration

| Method and path | Who | What |
|---|---|---|
| `POST /cases` (JSON, or multipart with `file`) | See below | Open a case |
| `GET /cases?kind&status` | `academic_cases.manage` or `.decide` | Cases |
| `GET /cases/mine`, `GET /cases/:id` | The student; staff handling it | Students never see internal notes |
| `PUT /cases/:id/assignee` `{ userId }` | `academic_cases.manage` | Choose an investigator |
| `POST /cases/:id/notes` `{ body, visibleToStudent?, file? }` | Both sides | Staff notes are internal unless `visibleToStudent` |
| `GET /cases/:id/notes/:eventId/file` | Both sides | An attached file |
| `POST /cases/:id/withdraw` | The student who opened it | Withdraw |
| `POST /cases/:id/decision` `{ outcome, decisionNote, remedy? }` | `academic_cases.decide`, not who opened or investigated it | Close |

| `kind` | Opened by | Send | `outcome` |
|---|---|---|---|
| `appeal` | Student | `resultId`, `grounds` | `upheld` `partly_upheld` `rejected` |
| `special_consideration` | Student | `gradebookId`, `grounds` | `granted` `refused` |
| `misconduct` | `academic_cases.manage` | `incidentId`, or `studentId` and `gradebookId`; `grounds` | `proven` `not_proven` |

- Whoever marked the work cannot see or handle the case.
- An open misconduct case holds the result. Use `/results/:id/restore` after the decision.
- A decision changes no marks. Use a mark change request for that.
- `remedy: "uncapped_resit"` on a granted special consideration lifts the resit cap. Any other remedy is plain text.

## 6. Transcripts and certificates

| Method and path | Who | What |
|---|---|---|
| `GET /documents?enrolmentId&kind&serial` | `academic_documents.read` | Issued documents |
| `GET /documents/mine` | Students | Own live documents |
| `POST /documents/transcripts` `{ enrolmentId, replacesId?, reason? }` | `academic_documents.issue` | Issue now |
| `POST /documents/certificates` `{ enrolmentId, replacesId?, reason }` | `academic_documents.issue` | Ask for approval. The student must have completed |
| `GET /documents/:id`, `GET /documents/:id/pdf` | The student, `academic_documents.read` | Content, or a PDF with a QR code |
| `POST /documents/:id/revoke` `{ reason }` | `academic_documents.issue` | Immediate and final |
| `GET /verify/:token` | **Public** | `{ valid, status, type, serial, name, programme, institution, issuedOn }` |

The public check never shows marks. An unknown or revoked token gives only `valid` and `status`. Set `documents.signatories` before issuing anything, and `documents.verify_url` to the front-end page the QR code should open.

## Not included

Class question banks and quizzes belong to the teaching module. Exam room bookings end when the paper ends, so allow for extra time when booking.
