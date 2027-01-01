# What is left

## Template modules still on MongoDB

These files are in the repository but are **not connected to the app**. They work with school classes and single yearly fees, which the brief replaces with programmes, cohorts and terms, so each is best rebuilt in its phase and then deleted. Their tests in `__tests__` outside `api/` need MongoDB and are not run.

| Template module | Becomes | Phase |
|---|---|---|
| class, subject | cohorts, courses, offerings (tables exist) | 3 |
| attendance, assignment, submission | teaching and learning | 3 |
| result | assessments, moderation, release | 4 |
| feeStructure, classFee, studentFee, account | fee schedules, invoices, receipts | 5 |
| salary, employee attendance, lecturer | HR | 6 |
| theme, profile photo upload | settings | any |

`mongoose`, `cloudinary` and `joi` can be removed with the last of them.

## Suggested order

1. **Enquiries.** The brief's Phase 2 test runs "from enquiry to registered student". Applications are ready; lead capture is not built.
2. **Fees and payments**, ahead of the brief's order if the College wants to bill at registration.
3. **Teaching**, then **exams and results**. Results also complete the prerequisite check: until then staff must override prerequisites with a reason.

## Before real student data goes in

- Two-step sign-in (MFA) for privileged roles. The brief requires it and it is not built.
- An SMTP account, or verification codes are queued but never sent.
- Decisions only management can make: campus details, live programmes, fees, entry requirements, student number format, retention.
- Backups with a tested restore, and an independent security test.

## Front end (`iamcoportal`)

Sign-in, the access request form and the audit log use the same paths and fields as before. The student screens call `/admin/students` and expect school classes, so they need to move to `/students`. There are no applicant screens yet, and `applicant` is a role the front end does not know.
