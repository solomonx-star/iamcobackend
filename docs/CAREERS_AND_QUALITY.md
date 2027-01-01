# Careers, alumni and quality API

Everything is under `/api/v1`, needs `Authorization: Bearer <token>` unless marked public, and answers `{ data }`. Errors are `{ message, errors? }`. Lists marked *pages* accept `page` and `limit` and also answer `total` and `pagination`. Send files as `multipart/form-data` in a field named `file` (5 MB at most). A `202` means the request waits for a second person at `POST /approvals/:id/decision`.

# Careers: `/careers`

## For students and alumni

| Route | Use |
|---|---|
| `GET /job-board`; `POST /job-board/:id/apply` | Open opportunities for this person. Apply with `statement` and a CV file |
| `GET /my/applications`; `GET /applications/:id`; `GET /applications/:id/cv` | Own applications. Staff notes are never included |
| `POST /applications/:id/status` | The applicant may send `accepted`, `declined` or `withdrawn`; careers staff send the rest |
| `GET /my/placements`; `GET /placements/:id` | Own placements with logbook and hours |
| `PUT /placements/:id/log` | One day: `logDate` `attendance` (`present` `absent` `excused`) `hours` `activities` `learning`, and a file |
| `GET /events/open`; `POST, DELETE /events/:id/booking` | Events and a place at them |
| `GET, POST /my/support` | `kind`: `cv_review` `career_advice` `interview_practice` `entrepreneurship`; `details`, and a file |
| `GET, PUT /my/alumni-profile` | `headline` `employerName` `jobTitle` `industry` `location` `linkedinUrl` `bio` `inDirectory` `isMentor` `mentorTopics` `agreesToContact`. Nothing is shown to others unless `inDirectory` is true |
| `GET /directory?mentors=true&search=`; `POST /directory/:personId/mentorship` | People who chose to be listed; ask a mentor with `goal` |
| `GET /my/mentorships`; `POST /mentorships/:id/answer`; `POST /mentorships/:id/end` | `{ accept, reply }` |
| `GET /my/surveys`; `POST /my/surveys/:id/answer` | `enrolmentId` `outcome` (`employed` `self_employed` `further_study` `employed_and_studying` `looking_for_work` `not_looking`) `employerName` `jobTitle` `relatedToStudy` `monthsToFirstJob` `answers` |
| `GET /my/gifts` | Own gifts to the College |
| `GET /my/verifications`; `POST /my/verifications/:id/consent` | Who asked about this person's qualification; `{ agree }` |

## For staff

| Route | Needs |
|---|---|
| `GET /employers` `/employers/:id` `/opportunities` `/events` `/alumni` `/surveys` | `careers.read` |
| `POST, PATCH /employers`; `GET /employers/:id/agreement` | `careers.manage`. Only an employer with `status: approved` can have published opportunities |
| `POST, PATCH /opportunities`; `POST /opportunities/:id/status` | `careers.manage`. `kind`: `internship` `industrial_attachment` `job` `graduate_programme` `volunteering`; `audience`: `students` `alumni` `all`; `programmeIds` limits it |
| `GET /opportunities/:id/applications` | `careers.manage` |
| `POST, PATCH /events`; `/events/:id/publish` `cancel`; `GET, PUT /events/:id/attendees` | `careers.manage` |
| `GET /support`; `POST /support/:id/answer` | `careers.manage` |
| `GET /placements` | `placements.read`, or the placement's college supervisor |
| `POST, PATCH /placements`; `POST /placements/:id/status` | `placements.manage`, in the person's campus, department, programme or cohort |
| `POST /placements/:id/log/review` | `{ logIds, approve, note }`. Only approved hours count, and they also count towards the curriculum's practical requirement when `requirementId` is set |
| `POST /placements/:id/evaluation-link`; `POST /placements/:id/evaluations` | Emails the workplace supervisor a private link; or records an evaluation |
| `POST /placements/:id/letter`; `GET /placements/:id/letter.pdf` | Numbered letter of introduction |
| `POST /surveys`; `/surveys/:id/invite`; `/surveys/:id/answers` | `careers.manage`. Staff can enter an answer given by phone |
| `GET, POST /gifts`; `POST /gifts/:id/verification` | `careers.manage` records; someone with `payments.verify` confirms, and only then is it posted to the ledger |
| `GET /verifications`; `/verifications/:id/candidates` `match` `decision` | `verifications.manage` |

News for alumni goes out through `POST /broadcasts` with the audience `alumni`, and reaches only those who agreed to contact.

## Public, without signing in: `/public/careers`

| Route | Use |
|---|---|
| `POST /verifications` | An employer asks: `organisation` `contactName` `contactEmail` `purpose` `graduateName` `documentSerial` `programmeText` `finishedYear`. The answer holds a `reference` and an `accessCode`, shown once |
| `POST /verifications/result` | `{ reference, accessCode }`. Gives the qualification only after the graduate agrees and staff confirm. Until then it says only that the request is being handled |
| `GET, POST /placement-evaluations/:token` | The workplace supervisor's form, from the emailed link |

A certificate with a QR code is checked at once with `GET /academics/verify/:token`.

# Quality: `/quality`

## Policies

| Route | Use |
|---|---|
| `GET /library`; `GET /library/:id` | Policies in force for this person, with `acknowledgedAt`. For every signed-in user |
| `POST /library/:id/acknowledge` | `{ versionId }`, the version that was read. 409 when a newer one is in force |
| `GET /policy-versions/:id/file` | The file |
| `GET, POST /policies`; `GET, PATCH /policies/:id` | `policies.manage`. `code` `title` `category` `ownerId` `access` (`everyone` `staff` `restricted` with `roleCodes`) `needsAcknowledgement` `reviewMonths` |
| `PUT /policies/:id/draft` | The next version: `body` or a file, `changeSummary` `effectiveFrom` `reviewOn` |
| `POST /policies/:id/submit` | `{ reason }`. 202; the Principal approves. An approved version can never change |
| `GET /policies/:id/acknowledgements?waiting=true` | Who has and has not accepted it |
| `POST /policies/:id/retire` | `{ reason }` |

## Evidence, reviews and actions

| Route | Use |
|---|---|
| `GET, POST /evidence`; `GET /evidence/:id/file`; `POST /evidence/:id/archive` | *pages.* `category`: `programme_approval` `accreditation` `staff_qualification` `curriculum` `moderation` `student_outcomes` `graduation` `facilities` `finance` `other`. `replacesId` archives the old item. `isConfidential` hides it from people who only read |
| `GET, POST /reviews`; `GET, PATCH /reviews/:id` | *pages.* `kind`: `programme_review` `course_evaluation` `teaching_review` `moderation_review` `internal_audit` `external_audit` `service_review` |
| `POST /reviews/:id/complete` | `{ summary, from, to }`. Keeps a copy of the main academic figures in `indicators` |
| `GET, POST /actions`; `GET, PATCH /actions/:id`; `GET /my/actions` | *pages.* `finding` `action` `risk` (`low` `medium` `high` `critical`) `ownerId` `dueOn` `reviewId`. A change needs a `reason` |
| `POST /actions/:id/updates` | The owner records progress: `note`, and a file as evidence |
| `POST /actions/:id/close` | `{ reason }`. 202; someone other than the owner approves |
| `GET, PUT /outcomes/:curriculumId` | `{ outcomes[{ code, description, courses[{ courseId, level, howAssessed }] }] }`, replaced as a whole. `gaps` lists outcomes never assessed and courses without an outcome |

Student evaluations and teaching observations are under `/teaching`.

## Reports to regulators

No agency's form is built in. Staff enter it as a template, name where the requirement comes from, and the Principal approves it.

| Route | Use |
|---|---|
| `GET /report-templates/choices` | What a section can hold |
| `GET, POST /report-templates`; `POST /report-templates/:id/submit` | `code` `name` `agency` `requirementSource` `sections`. Saving under an approved code starts the next version |
| `GET, POST /reports`; `GET, PATCH /reports/:id` | `templateId` `title` `periodFrom` `periodTo` `dueOn`; then `answers{ sectionKey: text }` and `evidenceIds`. `missing` lists what is left to do |
| `POST /reports/:id/submit` | `{ reason }`. 202. Figures are fixed here, and the Principal approves those figures |
| `GET /reports/:id/pdf`; `GET /reports/:id/registers/:key.xlsx` | The file to send. A PDF that is not approved says so at the top |
| `POST /reports/:id/sent` | `sentOn` `sentHow` `agencyReference` `agencyResponse`. Later calls add the agency's answer |

Section types: `text` (`prompt`, `required`), `kpis` (`codes`, `groupBy`), `register` (`register`), `evidence` (`categories`, `required`).

Figures cover the whole College. Lists of named people are hidden (`hidden: true`, with `rowCount`) from anyone without the permission for those records, in the PDF too, so the Principal or the Registrar downloads the full file.

## Retention and disposal

| Route | Use |
|---|---|
| `GET, POST /retention-rules` | `recordType` `keepMonths` `countedFrom` `basis` `disposalMethod` `reason`. 202. With `settingKey` (`retention.leads_months` or `retention.web_events_months`) an approved rule also sets the automatic clean-up |
| `GET, POST /disposals`; `POST /disposals/:id/done` | Propose, approve, then record `doneOn` `method` `witnessedBy`. Refused while the rule still protects the records |

The system destroys nothing because of a disposal record: it documents what staff did.

## Settings to confirm

| Key | Starting value |
|---|---|
| `placements.max_daily_hours` | 12 |
| `placements.log_within_days` | 14 |
| `placements.evaluation_link_days` | 30 |
| `placements.evaluation_criteria` | Attendance, quality of work, practical skills, teamwork, initiative |
| `verifications.student_consent_days` | 14 |
| `quality.remind_days` | 14 |

These are placeholders, not College policy.
