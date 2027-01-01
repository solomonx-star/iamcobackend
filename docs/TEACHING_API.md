# Timetable, teaching and learning API

Everything is under `/api/v1`, needs `Authorization: Bearer <token>` and answers `{ data }`. Errors are `{ message, errors? }`. Ids are UUIDs, dates are `YYYY-MM-DD`, and times sent to the API are ISO 8601. Freetown is on UTC all year, so `09:00` in Freetown is `T09:00:00Z`.

`classes`, `subjects`, `/attendance`, `/assignment` and `/submission` keep their existing paths and response shapes. This page covers what was added.

## Who may do what

| Person | How the API knows | Can |
|---|---|---|
| Lecturer of a subject | An active allocation: lead, co-lecturer or assistant | Edit its page, set and grade work, mark attendance, moderate |
| Student of a subject | Registered for the linked course offering, or a member of the class when none is linked | See released content, hand in work, take part |
| Class lecturer, and staff with `classes.read` | Class record or role | Read only |
| Timetable staff | `timetable.manage` | Schedule, move and cancel any session |

## Working on slow connections

- **Uploads come in pieces.** `POST /learning/uploads` gives a `chunkSize` and `totalChunks`. Send each piece with `PUT .../chunks/:position` (from 0, `Content-Type: application/octet-stream`). After a break, `GET /learning/uploads/:id` lists the pieces in `received`, so send only the missing ones. Then `POST .../finish` gives the `fileId` to use in a material, assignment, submission or quiz answer. Unfinished uploads are dropped after two days.
- **Downloads resume.** `GET /learning/files/:fileId` accepts `Range` and `If-None-Match`. Course pages give `sizeBytes` and `sha256`, so the app can warn before a large download and skip files the phone already has.
- **Retries are safe.** Make a UUID on the phone and send it as `clientRef` when handing in work, starting a topic or posting. Sending the same one again returns the first result. Quiz answers, and a session's attendance register with the same marks, can also be sent again.
- **One request opens the app.** `GET /learning/home` (student) and `GET /teaching/home` (lecturer) hold the first screen.

## Timetable: `/timetable`

| Route | Use |
|---|---|
| `GET /me?from&to` | My classes, as lecturer or student. A week from today by default, 120 days at most |
| `GET /sessions?from&to` and `subjectId` `classId` `lecturerId` `roomId` `cohortId` `campusId` | Sessions staff may see |
| `POST /sessions` | One session: `subjectId` `startsAt` `endsAt`, and optionally `roomId` `place` `meetingLink` `deliveryMode` `kind` `title` `lecturerId` `equipment[{equipmentId, quantity}]` `makesUpFor` `overrideReason` |
| `POST /sessions/series` | A whole term: `from` `to` `meetings[{weekday, startsAt: "09:00", endsAt, roomId}]` `skipDates`. Left out, the dates and pattern come from the course offering. `dryRun: true` only reports. `skipConflicts: true` creates the rest |
| `POST /sessions/series/:seriesId/cancel` | Cancel what is left: `reason`, `from` |
| `GET, PATCH /sessions/:id` | Read or change. The session's lecturer may change `title` and `meetingLink` |
| `POST /sessions/:id/cancel` | `reason`. Frees the room and tells the class |
| `POST /sessions/:id/meeting` | Makes the online class and saves its link. 409 when no video service is connected (`GET /integrations`); paste a link into `meetingLink` instead |
| `POST /sessions/:id/join` | Student opens the online class. Returns `meetingLink` and a `notice` to show: the lecturer sees who opened it |
| `GET /sessions/:id/register` | The class list with saved marks, for calling the register |
| `PUT /sessions/:id/delivery` | What was taught: `taughtMinutes` `deliveryNote` `activities` `lessons[{lessonId, completed}]` |
| `GET, POST /rooms`, `PATCH /rooms/:id` | Rooms and labs |
| `GET /rooms/free?campusId&startsAt&endsAt&capacity&kind` | Free rooms, smallest first |
| `GET, POST /rooms/:id/bookings`, `DELETE /bookings/:id` | Events and maintenance. Classes and exams book through their own routes |
| `GET, POST /equipment`, `PATCH /equipment/:id` | Equipment counts |
| `GET, POST /closures`, `DELETE /closures/:id` | Holidays and other closed days |

A clash answers 409 with `errors: [{ type, message, canOverride }]`. Types are `lecturer`, `room`, `online`, `equipment`, `capacity`, `students`, `class`, `closed`, `availability` and `workload`. Where `canOverride` is true, send again with `overrideReason`. A lecturer, room, link or piece of equipment already in use can never be overridden.

Mark a session with `POST /attendance/mark-attendance { sessionId, records[{studentId, status}] }`. Later corrections need `attendance.correct`.

## Teaching: `/teaching`

| Route | Use |
|---|---|
| `GET /home` | Lecturer's week, registers missing, sessions to record, work to mark |
| `GET /workload?from&to&lecturerId`, `GET /workload/me` | Hours, sessions held, cancelled and not made up, cover, missing registers, late marking |
| `GET /coverage?classId&lecturerId&termId` | Lessons and sessions done against plan. `behind` is true when coverage trails time by more than 10 points |
| `GET /offerings?termId&campusId&unassigned=true`, `PATCH /offerings/:id` | Course offerings, with who teaches them |
| `PUT /subjects/:id/offering` | `offeringId`, or null. Not allowed once there is attendance or submitted work |
| `GET, POST /subjects/:id/allocations`, `DELETE /allocations/:id` | `lecturerId` `role` `plannedHours`. A new lead takes over the sessions still to come |
| `GET, PUT /lecturers/:id/availability` | `weekly[{weekday, startsAt, endsAt, campusId}]` `maxWeeklyHours` |
| `POST /lecturers/:id/absences`, `DELETE /lecturers/:id/absences/:absenceId` | Dates only. Returns `sessionsAffected` |
| `GET, POST /subjects/:id/lessons`, `PATCH, DELETE /lessons/:id` | Lesson plans |
| `GET /subjects/:id/attendance-alerts`, `POST /attendance-alerts/:id/close` | Repeated absence and low attendance |
| `GET, POST /subjects/:id/evaluations`, `POST /evaluations/:id/answers`, `GET /evaluations/:id/results` | Anonymous feedback. Results come after closing, and only with enough answers |
| `GET /observations`, `POST /subjects/:id/observations`, `PUT /observations/:id/response` | Teaching observations |
| `GET, PUT /curricula/:id/requirements` | Practical hours, labs, workshops, internships, competencies and capstones, on a draft curriculum |
| `GET, POST /enrolments/:id/practical`, `POST /practical/:id/void` | A student's progress through them |

## Learning: `/learning`

| Route | Use |
|---|---|
| `GET /home` | Student's subjects, work due, announcements and week |
| `GET /subjects/:id/page` | Modules and materials, without note text. Locked modules say `not_released` or `previous_module` |
| `POST /subjects/:id/modules`, `PATCH, DELETE /modules/:id` | `title` `week` `releasesAt` `needsPrevious` `published` |
| `POST /modules/:id/materials`, `GET, PATCH, DELETE /materials/:id` | `kind` `title` and one of `body` `url` `fileId` |
| `PUT /materials/:id/completion` | Student marks it done |
| `GET /subjects/:id/progress?atRisk=true`, `GET /subjects/:id/progress/me` | Progress and reasons a learner is at risk |
| `GET /subjects/:id/marks` | The marks the gradebook reads |

### Assignments

Create with `POST /assignment/create-assignment`. New optional fields: `opensAt` `acceptsUntil` `latePenaltyPerDay` `latePenaltyMax` `rubric[{key, title, marks}]` `maxSubmissions` `isGroupWork` `needsOriginality` `holdMarks` `moduleId` `fileId`. Hand in with `POST /submission/submit-assignment` and `PATCH /submission/:id/resubmit`, adding `fileId` `clientRef` `originalityAccepted`. Grade with `PATCH /submission/:id/grade`: `score` or `rubricScores[{key, marks}]`, `feedback` `waivePenalty` `onlyThisStudent`. `score` is the mark after any late penalty and `rawScore` the mark before it.

| Route | Use |
|---|---|
| `PATCH /assignments/:id`, `POST /assignments/:id/cancel` | Change or withdraw |
| `GET /assignments/:id/status` | Every student: submitted, graded, returned, overdue |
| `POST /assignments/:id/extensions` | `studentId` `dueAt` `reason` |
| `POST /assignments/:id/release-marks` | Show marks that were held back |
| `POST /submissions/:id/return`, `GET /submissions/:id/history` | Send back to improve; every version handed in |
| `GET, PUT /subjects/:id/groups` | Saves the whole list: `groups[{id?, name, studentIds}]` |
| `POST /assignments/:id/peer-reviews`, `GET /peer-reviews/me`, `PUT, PATCH /peer-reviews/:id`, `GET /submissions/:id/peer-reviews` | Share out, write, hide and read reviews. They never change a mark |
| `GET /subjects/:id/integrity-flags`, `POST /integrity-flags`, `POST /integrity-flags/:id/close` | Concerns about a piece of work |

`GET, POST /submission/:id/similarity-checks`: the lecturer sends the current version to an outside similarity service (202) and reads `status` `percentage` `reportUrl` later. 409 when none is connected. The student's name is not sent. The result decides nothing: a lecturer who is worried raises an integrity flag.

### Quizzes

| Route | Use |
|---|---|
| `GET, POST /subjects/:id/question-banks`, `GET, POST /question-banks/:id/questions` | `questions[{type, prompt, marks, topic, difficulty, learningOutcome, explanation, ...}]` |
| `PATCH, DELETE /questions/:id`, `GET /questions/:id/history` | Edit, retire, earlier versions |
| `GET, POST /subjects/:id/quizzes`, `GET, PATCH /quizzes/:id` | `closesAt` `opensAt` `timeLimitMinutes` `maxAttempts` `attemptPolicy` `questionsPerAttempt` `shuffleQuestions` `shuffleOptions` `showAnswers` `needsOriginality` |
| `PUT /quizzes/:id/questions`, `POST /quizzes/:id/publish` `cancel` `extensions` | An extension may add `extraMinutes` |
| `POST /quizzes/:id/attempts` | Start, or return to the attempt already open |
| `PUT /attempts/:id/answers`, `POST /attempts/:id/submit`, `GET /attempts/:id` | Save often. When time ends, the saved answers are handed in |
| `GET /quizzes/:id/attempts`, `PUT /attempts/:id/marks` | Lecturer's list, and marks for written answers |

| Type | To create | `response` |
|---|---|---|
| `multiple_choice` | `options["..."]`, `correct[positions from 0]` | List of option ids. Several right answers must all be chosen |
| `true_false` | `correct: true` | `true` or `false` |
| `short_answer` | `accepted["..."]`, or leave out to mark by hand | Text. Capitals and extra spaces are ignored |
| `matching` | `pairs[{left, right}]`, `extraRight["..."]` | List of right-hand ids, in the order of `left`. Part marks are given |
| `essay` | | Text |
| `file` | | `fileId` beside the answer |

### Class discussion

| Route | Use |
|---|---|
| `GET, POST /subjects/:id/topics` | `kind`: `announcement` (lecturers only), `discussion` or `question`. `groupId` keeps it inside one group |
| `GET, PATCH /topics/:id`, `POST /topics/:id/posts` | Pin, lock, hide, or `reviewPosts: true` to approve posts first |
| `PATCH /posts/:id`, `PUT /posts/:id/moderation`, `POST /posts/:id/reports` `mark-answer` | |
| `GET, POST /subjects/:id/polls`, `PUT /polls/:id/vote`, `POST /polls/:id/close` | Nobody sees who chose what |

## Settings

Change with `PUT /settings/:key`.

| Key | Starts at |
|---|---|
| `attendance.exam_threshold` | 75 |
| `attendance.alert_absences` / `alert_percentage` / `alert_minimum_sessions` | 3 / 75 / 4 |
| `attendance.mark_within_days` | 7 |
| `teaching.max_weekly_hours` | No limit |
| `teaching.marking_days` | 14 |
| `teaching.evaluation_minimum_responses` | 5 |
| `learning.live_class_hosts` | Google Meet, Zoom, Teams, Jitsi |
| `learning.max_file_mb` | 25 |
| `learning.at_risk` | Attendance 75, average 50, 2 overdue, 14 days inactive |
| `learning.due_soon_hours` | 48 |
| `learning.originality_statement` | A short statement |

These are starting values chosen by the developer. Management should confirm them.
