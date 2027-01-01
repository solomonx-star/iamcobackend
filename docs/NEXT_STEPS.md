# What is left

## Suggested order

1. **Enquiries.** The brief's Phase 2 test runs "from enquiry to registered student". Applications are ready; lead capture is not built.
2. **Teaching.** Class groups work now. Course offerings tied to terms and curricula should take over from `subjects` as the College moves to them.
3. **Exams and results.** Entry, publication and locking work now. Moderation, several assessments per subject, credit-weighted averages, transcripts and report cards are still to build. Results can then complete the prerequisite check, which staff must override with a reason until then.
4. **Finance.** Built; see [FINANCE.md](FINANCE.md). Left: connect a real payment provider once the College chooses one, and make transcripts and registration check `financial_holds`.

## Before real student data goes in

- Two-step sign-in (MFA) for privileged roles. The brief requires it and it is not built.
- An SMTP account, or verification codes are queued but never sent.
- Decisions only management can make: campus details, live programmes, fees, entry requirements, grade scale, exam attendance threshold, number formats, retention.
- Backups with a tested restore, and an independent security test.

## Front end (`iamcoportal`)

The template's original paths answer as before, with these differences:

- **Ids are UUIDs.** A student's `_id` is the student record, not the login account.
- **Passwords are never set by staff.** Creating a student or lecturer, or `PATCH /admin/reset-password/:id`, emails a code instead. `newPassword` is ignored and no temporary password is returned.
- **Buttons must follow `permissions`** from `GET /auth/me`. Being an `admin` is no longer enough on its own.
- **Marks are drafts until published** by someone who did not enter them. There is no unpublish; a published mark changes through an approval.
- **A salary is paid by someone other than the person who prepared it**, and deleting one cancels it.
- **Recording a payment that is not cash answers 202** with `status: pending` and no receipt number until someone else verifies it.
- **Upload fields** are named `file`, as the front end already sends them.

There are no applicant screens yet, and `applicant` is a role the front end does not know.

The front end also calls features the template back end never had. They answer 404 until built: QR attendance, promotions, rankings, report cards, exams, timetable, calendar, announcements, chat, gallery, parents, fee analysis, subscription plans, archive and notification settings.
