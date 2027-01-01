# I AM Community College back end

Node.js, Express 5 and PostgreSQL. Built on the `iamcobackend` template, whose Mongoose layer is being replaced module by module.

**Working now:** accounts, scoped roles, approvals, audit trail, campuses, programmes, versioned curricula, intakes, admissions, student records, course registration, ID cards and legacy import.
**Not yet:** see [docs/PORTING.md](docs/PORTING.md). The tables are described in [docs/DATA_MODEL.md](docs/DATA_MODEL.md).

## Run it

```bash
npm install
cp .env.example .env            # set DATABASE_URL and JWT_SECRET
npm run migrate
ADMIN_PASSWORD='...' npm run seed:superadmin -- "First Last" first@example.com
ADMIN_PASSWORD='...' npm run seed:superadmin -- "Second Person" second@example.com
npm run dev
```

Two System Owners are needed because every role grant must be approved by someone other than the person who asked for it.

Run `npm run jobs` every few minutes (cron). It sends queued email and expires offers whose deadline has passed.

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
| Sign in | `POST /auth/login` `register` `forgot-password` `reset-password` (public); `verify-email` `resend-code` `logout`; `GET /auth/me` |
| Template compatible | `POST /super-admin/super-admin/login`, `POST /admin/admin-request` (public); `GET /super-admin/pending-admins`; `PATCH /super-admin/approve-admin/:id` |
| Staff | `GET, POST /users`; `GET /users/roles`; `GET /users/:id`; `PATCH /users/:id/suspend` `activate`; `POST /users/:id/send-reset`; `POST /users/:id/roles`; `DELETE /users/:id/roles/:grantId` |
| Governance | `GET /approvals`; `POST /approvals/:id/decision` `cancel`; `GET /audit-logs`; `GET (public), PUT /institution`; `GET /settings`; `PUT /settings/:key` |
| Set-up | `GET, POST, PATCH` on `/campuses` `/departments` `/programmes` `/courses` `/academic-years` `/terms` `/intakes`; `/programmes/:id/curricula`; `/curricula/:id` and `/submit`; `/intakes/:id/cohorts`; `/application-forms`; `POST /course-offerings`; `GET /open-intakes` (public) |
| Applicant | `POST /applications`; `GET /applications/mine`; `GET, PATCH /applications/:id`; `POST .../documents` `submit` `withdraw` `fee-waiver` `offer/response`; `GET .../offer/letter` |
| Admissions | `GET /applications` `stats` `export`; `PUT .../assignee`; `POST .../start-review` `documents/:id/check` `request-documents` `interviews` `interviews/:id/outcome` `reviews` `change-intake` `decision` `offer/conditions-met` `payments` `payments/:id/verification` |
| Registry | `POST /applications/:id/register` `link-person`; `GET /students`; `GET, PATCH /students/:id`; `GET, PUT /students/:id/photo`; `GET, PATCH /students/me`; `/students/enrolments/:id/` `change-requests` `offerings/:termId` `courses` `id-card`; `GET /students/verify-card/:token` (public) |
| Legacy import | `GET /students/imports/template`; `POST /students/imports` (preview); `GET /students/imports/:id`; `POST .../commit` `rollback` |

## Roles

`005_reference_data.js` gives each role from section 3 of the brief a starting set of permissions. Any grant can be limited to a campus, department, programme or cohort, and can expire. Management should confirm the list before launch.

| Needs a second person | Who can approve |
|---|---|
| Role grant | System Owner, Principal (never the person receiving it) |
| Application fee waiver | Principal, Finance Manager |
| Moving an application to another intake | Principal, Registrar |
| Enrolment status change or transfer | Principal, Registrar |
| Curriculum | Principal |
| Application fee payment | Finance Manager, if someone else recorded it |
| Admission decision | Principal or Admissions Manager, if someone else reviewed it |
