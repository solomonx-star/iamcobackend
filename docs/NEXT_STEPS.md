# What is left

## Suggested order

1. **Teaching.** Timetables, learning and workload work now. Link each subject to its course offering (`PUT /teaching/subjects/:id/offering`) so that course registration decides who is in the class. Not built: a similarity-check service (flags can hold its percentage and report link), calendar feeds, and attendance taken from a video provider.
2. **Exams and results.** Built; see [ACADEMICS_API.md](ACADEMICS_API.md). Management must approve a grading policy and name signatories before official documents can be issued. Online exams work without device lockdown, cameras or identity checks. Appoint setters for each exam bank.
3. **Finance.** Built; see [FINANCE.md](FINANCE.md). Left: connect a real payment provider once the College chooses one.
4. **Careers, quality and dashboards.** Built; see [CAREERS_AND_QUALITY.md](CAREERS_AND_QUALITY.md) and [REPORTING.md](REPORTING.md). Employers use private links and a public form; they have no login of their own.
5. **Staff and resources.** Built; see [HR.md](HR.md) and [RESOURCES.md](RESOURCES.md). Each ends with what the College must decide and what is not built.
6. **Still missing from the brief.** A parent or sponsor view of one student with consent, offer letters as PDF, actions on many applications at once, import of old fees, grades and staff, sending by SMS and WhatsApp, and automatic tests on every pull request.

## Before real student data goes in

- An SMTP account, or verification codes are queued but never sent.
- Teaching policies to confirm in `/settings`: attendance alert limits, days to mark a register, marking days, weekly teaching limit, at-risk limits, allowed class-link websites, largest file.
- Decisions only management can make: campus details, live programmes, fees, entry requirements, grade scale, exam attendance threshold, number formats, retention.
- Backups with a tested restore (scripts are ready, see [SECURITY.md](SECURITY.md)), and an independent security test.

## Front end (`iamcoportal`)

The template's original paths answer as before, with these differences:

- **Ids are UUIDs.** A student's `_id` is the student record, not the login account.
- **Sign-in may need a second step.** See [API_WEBSITE_AND_SERVICES.md](API_WEBSITE_AND_SERVICES.md). Staff pages stay empty until the front end has the setup and code screens.
- **Passwords are never set by staff.** Creating a student or lecturer, or `PATCH /admin/reset-password/:id`, emails a code instead. `newPassword` is ignored and no temporary password is returned.
- **Buttons must follow `permissions`** from `GET /auth/me`. Being an `admin` is no longer enough on its own.
- **Marks are published only after they are submitted, moderated and approved.** The publish button answers 409 until then. There is no unpublish; a submitted mark changes through an approval and needs `evidence`.
- **A salary is paid by someone other than the person who prepared it**, and deleting one cancels it.
- **Recording a payment that is not cash answers 202** with `status: pending` and no receipt number until someone else verifies it.
- **Upload fields** are named `file`, as the front end already sends them.

There are no applicant screens yet, and `applicant` is a role the front end does not know.

The front end also calls features the template back end never had. They answer 404 until built: QR attendance, promotions, rankings, report cards, exams, calendar, chat, gallery, parents, fee analysis, subscription plans, archive and notification settings.
