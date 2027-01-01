# What is left

## Suggested order

1. **Enquiries.** The brief's Phase 2 test runs "from enquiry to registered student". Applications are ready; lead capture is not built.
2. **Teaching.** Timetables, learning and workload work now. Link each subject to its course offering (`PUT /teaching/subjects/:id/offering`) so that course registration decides who is in the class. Not built: a similarity-check service (flags can hold its percentage and report link), calendar feeds, and attendance taken from a video provider.
3. **Exams and results.** Entry, publication and locking work now. Moderation, several assessments per subject, credit-weighted averages, transcripts and report cards are still to build. Results can then complete the prerequisite check, which staff must override with a reason until then.
4. **Finance.** Billing, receipts and reversals work now. Instalment plans, scholarships, refunds, reconciliation and online payment are still to build. Application fees have their own small table and should become ordinary invoices.

## Before real student data goes in

- Two-step sign-in (MFA) for privileged roles. The brief requires it and it is not built.
- An SMTP account, or verification codes are queued but never sent.
- Teaching policies to confirm in `/settings`: attendance alert limits, days to mark a register, marking days, weekly teaching limit, at-risk limits, allowed class-link websites, largest file.
- Decisions only management can make: campus details, live programmes, fees, entry requirements, grade scale, exam attendance threshold, number formats, retention.
- Backups with a tested restore, and an independent security test.

## Front end (`iamcoportal`)

The template's original paths answer as before, with these differences:

- **Ids are UUIDs.** A student's `_id` is the student record, not the login account.
- **Passwords are never set by staff.** Creating a student or lecturer, or `PATCH /admin/reset-password/:id`, emails a code instead. `newPassword` is ignored and no temporary password is returned.
- **Buttons must follow `permissions`** from `GET /auth/me`. Being an `admin` is no longer enough on its own.
- **Marks are drafts until published** by someone who did not enter them. There is no unpublish; a published mark changes through an approval.
- **A salary is paid by someone other than the person who prepared it**, and deleting one cancels it.
- **Upload fields** are named `file`, as the front end already sends them.

There are no applicant screens yet, and `applicant` is a role the front end does not know.

The front end also calls features the template back end never had. They answer 404 until built: QR attendance, promotions, rankings, report cards, exams, calendar, chat, gallery, parents, fee analysis, subscription plans, archive and notification settings.
