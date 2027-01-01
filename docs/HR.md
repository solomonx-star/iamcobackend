# Staff (HR)

Covers the HR parts of section 11 of the brief. The code is in `src/hr`; the tables are in migration `501`. Workload is in [TEACHING_API.md](TEACHING_API.md) and payroll in [FINANCE.md](FINANCE.md).

## Who sees what

Staff files are separate from student records and closed to every role that is not listed here, System Owners included.

| Permission | Given to | Allows |
|---|---|---|
| `hr.read` | HR Officer, Principal | Staff files without documents, contracts, leave, checklists, reviews |
| `hr.manage` | HR Officer | Changing all of these |
| `hr.documents` | HR Officer | Opening staff documents and medical certificates |
| `hr.revoke_access` | HR Officer, Principal, System Owner | Ending someone's access at once |
| `approve.contract` | Principal | |
| `approve.leave`, `approve.biography` | Principal, HR Officer, Head of Department | |
| `payroll.manage` (finance) | as in finance | Payroll inputs only |

- A grant can be limited to a campus or department. People outside it look as if they do not exist (404).
- Nobody changes their own file through the HR routes, whatever their role.
- The audit trail records which field changed, never the value. Each opening of a document is recorded.
- Pay, the reason for leave and medical papers never appear in approvals, messages or the audit trail.

## Conventions

`/hr` is under `/api/v1`. Answers are `{ data }`; lists with pages add `total`, `page`, `limit` and `totalPages`. Names are camelCase, dates are `YYYY-MM-DD`. **202** means another person must approve it, with `POST /approvals/:id/decision`. **409** messages can be shown to the user. In the tables, `?` marks an optional field.

Where a route takes a **file**, send `multipart/form-data` with the file in `file` and the JSON body as text in `data`. The two document routes are the exception: they take plain form fields.

`:id` in `/hr/staff/:id` is the **user id**.

## Endpoints

### For the signed-in member of staff

| Method and path | Body or query | Answer |
|---|---|---|
| `GET /hr/me` | | Own file |
| `PUT /hr/me/emergency-contacts` | `contacts: [{ name, phone, relationship?, address? }]`, at most 5 | |
| `POST /hr/me/background` | `kind` (`qualification`, `experience`, `development`), `title`, `organisation`, `detail?`, `startedOn?`, `endedOn?`, `hours?`, `documentId?` | 201 |
| `DELETE /hr/background/:id` | | Until HR has verified it |
| `POST /hr/me/documents` | form: `file`, `kind`, `title`, `issuedOn?`, `expiresOn?` | 201 |
| `GET /hr/documents/:id/file` | | The file |
| `POST /hr/me/biography` | `biography` | 202 |
| `DELETE /hr/staff/:id/biography` | own id | Comes off the website at once |
| `GET /hr/me/contracts` | | Approved and ended contracts |
| `POST /hr/contracts/:id/accept` | | |
| `GET /hr/me/leave`, `GET /hr/me/leave/balances` | `year?` | `entitled`, `taken`, `waiting`, `left` (`null` where no limit is set) |
| `POST /hr/me/leave` | `leaveTypeId`, `startsOn`, `endsOn`, `halfDay?` (`morning`, `afternoon`), `reason?`, `coverNote?`, file? | 202 |
| `POST /hr/leave/:id/cancel` | | Before it starts |
| `GET /hr/me/tasks`, `POST /hr/tasks/:id/close` | `outcome` (`done`, `not_needed`), `note?` | Onboarding and offboarding tasks given to this person |
| `GET /hr/me/reviews`, `GET /hr/reviews/:id` | | The reviewer's part shows once it is shared |
| `PUT /hr/reviews/:id/self-assessment` | `selfAssessment`, `submit?` | |
| `POST /hr/reviews/:id/acknowledge` | `response?` | |

Document kinds: `identity`, `credential`, `licence`, `work_permit`, `contract`, `medical`, `reference`, `disciplinary`, `other`. Staff cannot add a `disciplinary` document to their own file.

### Staff files

| Method and path | Body or query |
|---|---|
| `GET /hr/staff` | `campusId`, `departmentId`, `status`, `employmentType`, `search` |
| `POST /hr/staff` | `firstName`, `lastName`, `email`, `portalRole` (`admin`, `lecturer`), `middleName?`, `phone?`, `employeeId?`, `position?`, `campusId?`, `departmentId?`, `lineManagerId?`, `employmentType?`, `dateOfJoining?`. The account has no rights until a role is approved |
| `GET /hr/staff/:id`, `PATCH /hr/staff/:id` | The same work fields, and `person: { dateOfBirth, gender, nationality, nationalId, phone, address }` |
| `POST /hr/staff/:id/move` | `position?`, `campusId?`, `departmentId?`, `lineManagerId?`, `keepRoleGrantIds`, `reason`. Roles that are not kept end at once |
| `PUT /hr/staff/:id/emergency-contacts`, `POST .../background`, `POST .../documents`, `POST .../biography` | As above, for someone else |
| `POST /hr/background/:id/verify`, `POST /hr/documents/:id/withdraw` | |
| `POST /hr/staff/:id/revoke-access` | `reason`. Ends roles, sessions and codes, and suspends the account |
| `GET /public/staff` | Public. Only people with an approved biography: name, position, department, biography, photo |

### Contracts

| Method and path | Body or query |
|---|---|
| `GET /hr/contracts`, `GET /hr/contracts/:id`, `GET .../file` | `status`, `kind`, `userId`, `campusId` |
| `POST /hr/staff/:id/contracts` | `kind` (`contract`, `engagement_letter`), `position`, `employmentType` (`full_time`, `part_time`, `adjunct`, `volunteer`, `intern`), `startsOn`, `endsOn?`, `payBasis` (`monthly`, `hourly`, `fixed_sum`, `unpaid`), `payAmount?`, `weeklyHours?`, `terms?`, `reason`, file?. 202 |
| `POST /hr/contracts/:id/end` | `endedOn`, `reason` |

A person has one contract at a time; engagement letters may run beside it. An approved contract cannot be edited: end it and make another.

### Leave

| Method and path | Body or query |
|---|---|
| `GET /hr/leave-types`, `POST`, `PATCH /hr/leave-types/:id` | `name`, `daysPerYear?`, `isPaid?`, `needsDocument?`, `needsNotice?`, `isActive?` |
| `GET /hr/leave`, `GET /hr/leave/:id`, `GET .../file` | `status`, `userId`, `campusId`, `departmentId`, `from`, `to`. One request also shows the balance and how many classes it touches |
| `GET /hr/leave/calendar` | `from`, `to`, `campusId`. Names and dates only |
| `POST /hr/staff/:id/leave` | For someone else, also without notice |
| `GET /hr/staff/:id/leave-balances`, `PUT .../leave-entitlements` | `leaveTypeId`, `year`, `days`, `note?` |

Days are counted on the campus's working days without its closed days. Approved leave of a lecturer blocks the timetable for those dates.

### Joining and leaving

| Method and path | Body or query |
|---|---|
| `GET /hr/checklists`, `GET /hr/checklists/:id` | `kind`, `open`. While someone is leaving, `outstanding` lists what they still hold: classes, staff they manage, library books and charges, assets, equipment, maintenance work |
| `POST /hr/staff/:id/onboarding` | `tasks?: [{ title, assignedTo?, dueOn? }]`. Without them the list in settings is used |
| `POST /hr/staff/:id/offboarding` | `lastWorkingDay`, `reason`, `endAccessNow?`, `tasks?` |
| `POST /hr/checklists/:id/tasks`, `.../complete`, `.../cancel` | `complete` takes `overrideReason?` when something is outstanding |

**Access ends by itself** after the last working day, when `npm run jobs` runs, even if the checklist is still open. `endAccessNow` or `revoke-access` does it at once.

### Performance reviews and reports

| Method and path | Body or query |
|---|---|
| `GET /hr/reviews`, `POST /hr/staff/:id/reviews`, `POST /hr/reviews/:id/cancel` | `reviewerId`, `title`, `periodFrom`, `periodTo` |
| `PUT /hr/reviews/:id` | The reviewer: `ratings: [{ key, rating 1 to 5, comment? }]`, `strengths?`, `improvements?`, `goals: [{ title, dueOn? }]`, `share?` |
| `GET /hr/reports/attendance` | `from`, `to`, `campusId`, `departmentId` |
| `GET /hr/reports/expiring` | `days` (60) |
| `GET /hr/reports/payroll-inputs`, `.csv` | `month` (`YYYY-MM`). Contract, pay basis, attendance and leave for Finance. It pays nobody |

## Who approves

| Step | Who |
|---|---|
| Contract or engagement letter | Principal, never the person it is for or who wrote it |
| Leave | Principal, HR Officer or Head of Department, never the person taking it or who asked |
| Public biography | Principal, HR Officer or Head of Department, if someone else sent it |

## What the College must decide

Nothing here is legal advice; the values must be checked against the College's contracts and Sierra Leone employment law.

| Setting | Starting value |
|---|---|
| Leave types and days a year (`/hr/leave-types`) | Types exist with **no number of days**, so no limit applies until HR sets one |
| `leave.working_days` | Monday to Friday |
| `leave.minimum_notice_days` | 0 |
| `hr.expiry_alert_days` | 60, 30, 7 and 0 days before |
| `hr.onboarding_tasks`, `hr.offboarding_tasks` | Short general lists |
| `hr.review_criteria` | Four general criteria |

## Known limits

- No recruitment: vacancies, applicants and interviews for jobs are not recorded.
- Leave does not carry over by itself. HR sets each year's entitlement.
- Contracts are accepted in the system, without a qualified electronic signature.
- How long staff files are kept is not set.
