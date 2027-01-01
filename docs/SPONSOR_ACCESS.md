# Parent and sponsor view

Base path: `/api/v1/sponsor-access`. A parent, guardian or sponsor sees one student only when that student has invited them, and only the parts the student chose. The College cannot open it for the student.

`shares` holds any of `account` (fees and payments), `results` (published results) and `attendance` (totals). Nothing else about the student is ever shown, and nothing can be changed from this view.

## Student

| Route | Body and notes |
|---|---|
| `GET /given` | Everyone invited so far. `status` is `invited` `active` `expired` or `ended` |
| `POST /given` | `name` `email` `relationship` (`parent` `guardian` `sponsor` `other`) `shares[]` `expiresOn?`. Emails a code that works for 14 days. At most 5 people at once |
| `PATCH /given/:id` | `shares?` `expiresOn?`. Works at once |
| `POST /given/:id/end` | Ends at once |

`PUT /consents/mine { "purpose": "sponsor_access", "granted": false }` ends all of them together.

## Parent or sponsor

| Route | Body and notes |
|---|---|
| `POST /accept` (public) | `code` `firstName` `lastName` `password` `phone?`. Makes an account with `role: "parent"`, then sign in as usual. 409 when the address already has an account |
| `POST /claim` | `code`. For someone already signed in with the invited address |
| `GET /students` | `studentId` `name` `studentNumber` `relationship` `shares` `expiresOn` |
| `GET /students/:studentId/account` `statement` `statement.pdf` | Needs `account`. The statement takes `from` and `to` |
| `GET /students/:studentId/results` | Needs `results` |
| `GET /students/:studentId/attendance` | Needs `attendance` |

403 means the student does not share that part. 404 means no access, whether it ended or never was. Every look is in the audit trail.

## Registry

`GET /of-student/:studentId` lists who has access, for staff who may read the student (`students.read`).

## For the College to decide

- Whether a parent of a student under 18 may see the record without an invitation. Today nobody can, whatever the student's age.
- Whether organisations that fund many students need a view of all of them. Today each student invites them.
