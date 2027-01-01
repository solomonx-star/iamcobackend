# I AM Community College back end

Node.js, Express 5 and PostgreSQL. PostgreSQL is the only database; uploaded files are stored in it too.

**Working now:** accounts, scoped roles, approvals, audit trail, campuses, programmes, versioned curricula, intakes, admissions, student records, course registration, ID cards, legacy import, classes, subjects, timetables, rooms, attendance, course pages, assignments, quizzes, class discussion, lecturer workload, gradebooks and results, exam timetables, boards of examiners, appeals, transcripts and certificates, fees, payroll, student accounts, scholarships, refunds, payment verification, general accounting, staff files, contracts, leave, onboarding and offboarding, performance reviews, library, assets, equipment booking, maintenance, stores, purchasing, themes, uploads, two-step sign-in, website content, enquiries, messages, helpdesk, personal data requests, internships, employers, alumni, qualification checks, policies, quality reviews, reports to regulators, dashboards and KPIs, imports of old balances, grades, attendance and staff, a parent and sponsor view.
**Not yet:** see [docs/NEXT_STEPS.md](docs/NEXT_STEPS.md). The tables are described in [docs/DATA_MODEL.md](docs/DATA_MODEL.md). Timetable, teaching and learning routes are in [docs/TEACHING_API.md](docs/TEACHING_API.md). Finance is in [docs/FINANCE.md](docs/FINANCE.md). Staff is in [docs/HR.md](docs/HR.md), and the library, assets, maintenance, stores and purchasing in [docs/RESOURCES.md](docs/RESOURCES.md). Careers, alumni and quality are in [docs/CAREERS_AND_QUALITY.md](docs/CAREERS_AND_QUALITY.md). Dashboards are in [docs/REPORTING.md](docs/REPORTING.md), with every formula in [docs/KPIS.md](docs/KPIS.md). Every table and column is in [docs/DATA_DICTIONARY.md](docs/DATA_DICTIONARY.md). Checks, staging and monitoring are in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).
**No real payment provider is connected.** Online payment works only with a simulated one.

## Run it

```bash
npm install
cp .env.example .env            # set DATABASE_URL, JWT_SECRET, DATA_ENCRYPTION_KEY, PUBLIC_API_URL and WEBSITE_URL
npm run migrate
ADMIN_PASSWORD='...' npm run seed:superadmin -- "First Last" first@example.com
ADMIN_PASSWORD='...' npm run seed:superadmin -- "Second Person" second@example.com
npm run dev
```

Two System Owners are needed because every role grant must be approved by someone other than the person who asked for it. Each must set up two-step sign-in at first sign-in; until then their rights are withheld.

Run `npm run jobs` every few minutes (cron). It sends queued email and group messages, follows up online payments and refunds, sends fee, work and quality reminders, expires offers, hands in quizzes whose time is up, ends the access of staff who have left, warns before documents and licences expire, sends library reminders, opens planned maintenance and applies retention periods.

Tests need an empty PostgreSQL database with "test" in its name. **The tests erase it.**

```bash
TEST_DATABASE_URL=postgres://user:password@localhost:5432/iamco_test npm test
```

In production, run migrations as the database owner and give the app a separate login with only SELECT, INSERT, UPDATE and DELETE. The triggers that protect the audit trail can be switched off by a table's owner.

## How an application becomes a student

1. An applicant registers and verifies their email, then starts an application for an open intake.
2. They save answers and upload documents, then submit. Missing items come back as a list.
3. Any application fee is recorded by one person and verified by another, or waived on approval. Review waits for this.
4. Admissions checks documents, can ask for more or hold an interview, and records a review.
5. Someone other than the reviewer decides: offer, conditional offer, reject, waitlist or defer. Offers stop at the intake's capacity.
6. The applicant accepts before the deadline.
7. The registry registers them, which creates the student number (or reuses the one they already have) and the enrolment.

Later status changes and transfers go through an approval, and the full history is kept.

## API

Everything is under `/api/v1` and takes `Authorization: Bearer <token>` unless marked public. Lists accept `page` and `limit`. Errors are `{ message, errors? }`.

| Area | Routes |
|---|---|
| Sign in | `POST /auth/login` `register` `forgot-password` `reset-password` (public); `verify-email` `resend-code` `phone/send-code` `phone/verify` `logout`; `GET /auth/me` |
| Access requests | `POST /super-admin/super-admin/login`, `POST /admin/admin-request` (public); `GET /super-admin/pending-admins`; `PATCH /super-admin/approve-admin/:id` |
| Staff | `GET, POST /users`; `GET /users/roles`; `GET /users/:id`; `PATCH /users/:id/suspend` `activate`; `POST /users/:id/send-reset`; `POST /users/:id/roles`; `DELETE /users/:id/roles/:grantId` |
| Governance | `GET /approvals`; `POST /approvals/:id/decision` `cancel`; `GET /audit-logs`; `GET (public), PUT /institution`; `GET /settings`; `PUT /settings/:key` |
| Set-up | `GET, POST, PATCH` on `/campuses` `/departments` `/programmes` `/courses` `/academic-years` `/terms` `/intakes`; `/programmes/:id/curricula`; `POST /programmes/:id/activation-requests`; `/curricula/:id`, `/submit` and `/retire`; `/intakes/:id/cohorts`; `/application-forms`; `POST /course-offerings`; `GET /open-intakes` (public) |
| Applicant | `POST /applications`; `GET /applications/mine`; `GET, PATCH /applications/:id`; `POST .../documents` `submit` `withdraw` `fee-waiver` `offer/response`; `GET .../offer/letter` and `offer/letter.pdf` |
| Admissions | `GET /applications` `stats` `export`; `POST /applications/bulk` ([below](#many-applications-at-once)); `PUT .../assignee`; `POST .../start-review` `documents/:id/check` `request-documents` `interviews` `interviews/:id/outcome` `reviews` `change-intake` `decision` `offer/conditions-met` `payments` `payments/:id/verification` |
| Registry | `POST /applications/:id/register` `link-person`; `GET /students`; `GET, PATCH /students/:id`; `GET, PUT /students/:id/photo`; `GET, PATCH /students/me`; `/students/enrolments/:id/` `change-requests` `offerings/:termId` `courses` `id-card`; `GET /students/verify-card/:token` (public) |
| Legacy import | `GET /students/imports/template`; `POST /students/imports` (preview); `GET /students/imports/:id`; `POST .../commit` `rollback`. Balances, grades, attendance and staff: `/imports`, see [docs/IMPORTS.md](docs/IMPORTS.md) |
| Parents and sponsors | `/sponsor-access`: see [docs/SPONSOR_ACCESS.md](docs/SPONSOR_ACCESS.md) |
| Operation | `GET /integrations` (which outside services are connected); outside `/api/v1`: `GET /health` (public), `GET /metrics` (token) |
| People | `/admin/` `create-student` `students` `students/:id` `create-lecturer` `lecturers` `lecturers/:id` `reset-password/:id` `my-institute` `my-institute/update` |
| Classes and subjects | `/class/` `create-class` `add-student` `remove-student` `assign-lecturer` `lecturer` `student` `:id` `:id/students`; `/subject/` `create-subject` `assign-lecturer` `lecturer` `student` `:id` |
| Attendance | `/attendance/` `mark-attendance` `registers/:id` (correct) `get-attendance` `summary/me` `subject` `eligibility/:id` `report/class` `analytics/class/:id`; `employee/mark-employee-attendance` `employee/get-employee-attendance` |
| Coursework | `/assignment/` `create-assignment` `me` `subject/:id` `class/:id`; `/submission/` `submit-assignment` `me` `assignment/:id` `:id/grade` `:id/resubmit` |
| Timetable, teaching, learning | `/timetable` `/teaching` `/learning`: see [docs/TEACHING_API.md](docs/TEACHING_API.md) |
| Results | `/admin/result/assign-marks`; `/admin/results/` `class/:id` `subject/:id` `publish-status` `publish` `:id/change-requests`; `/student/my-results` |
| Exams and records | `/academics/` `policies` `gradebooks` `exam-periods` `exams` `exam-banks` `exam-papers` `exam-scripts` `boards` `progress` `cases` `documents` `verify/:token` (public). Every endpoint is described in [docs/ACADEMICS_API.md](docs/ACADEMICS_API.md) |
| Fees | `/admin/fees/` `create` `assign` `assign/class` `students` `student/:id` `student/:id/payment` `student/:id/payments` `payment/:id/receipt` `payment/:id/reversal`; `/fees-structure`; `/account`; `/student/` `my-fees` `my-payments` |
| Finance and payments | `/finance` and `/payments`: see [docs/FINANCE.md](docs/FINANCE.md). `POST /payments/callbacks/:provider` (public, signed) |
| Careers, alumni and quality | `/careers` `/public/careers` (public) `/quality`: see [docs/CAREERS_AND_QUALITY.md](docs/CAREERS_AND_QUALITY.md) |
| Dashboards and reports | `/reporting`: see [docs/REPORTING.md](docs/REPORTING.md) |
| Staff (HR) | `/hr`: see [docs/HR.md](docs/HR.md). `GET /public/staff` (public) |
| Library, assets, maintenance, stores, purchasing | `/library` `/assets` `/equipment` `/maintenance` `/incidents` `/stores` `/procurement`: see [docs/RESOURCES.md](docs/RESOURCES.md) |
| Payroll | `/salary/` `pay-salary` (prepare) `salary-slips` `summary/:month` `lecturer/:id` `:id` `:id/mark-paid` |
| Look and files | `/theme`; `GET /theme/active` (public); `/upload/` `profile-photo` `institute-logo` `assignment-file`; `GET /files/:id/:signature` (public, signed link) |

Sign-in with a second step, messages, the public website, enquiries, the helpdesk and privacy have their own guide: [docs/API_WEBSITE_AND_SERVICES.md](docs/API_WEBSITE_AND_SERVICES.md). Security, backups and incidents: [docs/SECURITY.md](docs/SECURITY.md).

A student is billed once per class or fee structure. Send `termId` to bill the same one again in another term.

**Fees on the original screens need a second person.** `POST /admin/fees/assign/class` answers **202** when the fees are new or changed. `POST` and `PUT /fees-structure` answer as before, with `pendingApprovalId` and the message "Sent for approval". Nobody is billed from it until someone else approves. While a change to an approved structure waits, the earlier amounts stay in force. Assigning fees that are already approved bills at once, as before.

### Many applications at once

`POST /applications/bulk` with `applicationIds` (1 to 100) and an `action`:

| `action` | Also send | Needs |
|---|---|---|
| `assign` | `userId` | `applications.review` |
| `start_review` | `note?` | `applications.review` |
| `request_documents` | `message` | `applications.review` |
| `decision` | `decision` (`offer` `reject` `waitlist` `defer`), `note?`, `acceptBy?` | `applications.decide` |

Each application passes the same checks as on its own, so a refusal on one does not stop the others. The answer is 200 with `{ requested, done, refused, results: [{ applicationId, done, status?, message? }] }`: show the refused ones. A conditional offer states its own conditions and is made one at a time.

## Roles

`005_reference_data.js` and `006_template_modules.js` give each role from section 3 of the brief a starting set of permissions. Any grant can be limited to a campus, department, programme or cohort, and can expire. Management should confirm the list before launch.

| Needs a second person | Who can approve |
|---|---|
| Role grant | System Owner, Principal (never the person receiving it) |
| Application fee waiver | Principal, Finance Manager |
| Moving an application to another intake | Principal, Registrar |
| Enrolment status change or transfer | Principal, Registrar |
| Opening a new programme | Principal |
| Curriculum | Principal |
| Application fee payment | Finance Manager, if someone else recorded it |
| Admission decision | Principal or Admissions Manager, if someone else reviewed it |
| Grading policy | Principal |
| Exam paper | Head of Department, Principal or Examinations Officer, if they never set questions for it |
| Moderating marks | Head of Department or Examinations Officer, if someone else entered them |
| Approving marks | Principal or Examinations Officer, if someone else entered and moderated them |
| Publishing results | Principal, Head of Department or Examinations Officer, if someone else entered them |
| Change to submitted marks | Principal, Examinations Officer |
| Board of Examiners decisions | Principal, if someone else prepared them |
| Appeal, misconduct or special consideration | Principal, if someone else opened and investigated it |
| Certificate | Principal |
| Payment reversal | Principal, Finance Manager |
| Fees of a class and fee structures on the original screens | Principal, Finance Manager |
| Import of old records, and undoing one | See [docs/IMPORTS.md](docs/IMPORTS.md) |
| Group message or message template | Principal, Admissions Manager, System Owner |
| Accreditation wording | Principal |
| Erasing personal data | Principal |
| Removing two-step sign-in from an account | System Owner, Principal |
| Payment that is not cash | Finance Manager, if someone else recorded it |
| Fee schedules, credits, refunds, awards, journals, bills, vouchers, budgets | See [docs/FINANCE.md](docs/FINANCE.md#who-approves) |
| Staff contracts, leave, public biographies | See [docs/HR.md](docs/HR.md#who-approves) |
| Requisitions, stock corrections, asset disposal, library charges | See [docs/RESOURCES.md](docs/RESOURCES.md#who-approves) |
| Paying a salary | Principal, Finance Manager, if someone else prepared it |

Lecturers need no role for their own classes: being assigned to a class or subject, as lead, co-lecturer or assistant, is what lets them mark attendance, set work and grade it.
