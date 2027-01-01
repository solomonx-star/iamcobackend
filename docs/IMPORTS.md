# Importing old records

Base path: `/api/v1/imports`. Student records came first and keep their own routes under `/students/imports`; import those before anything here.

| Kind | What it loads | Prepares | Approves | Rows at once |
|---|---|---|---|---|
| `fees` | One balance per student, as it stood when the old books closed | `fees.manage` | `approve.journal` | 1,000 |
| `grades` | Final results from before this system | `results.enter` | `results.approve` | 5,000 |
| `attendance` | Old class registers | `attendance.correct` | `approve.import` | 20,000 |
| `staff` | Staff records | `hr.manage` | `approve.import` | 1,000 |

## The steps

1. **Template.** `GET /:kind/template` is a CSV with the headings. `GET /:kind/columns` explains each one.
2. **Preview.** `POST /:kind` checks every row and loads nothing. The browser turns the spreadsheet into `rows`.
3. **Fix or skip.** `GET /:kind/:id/rows?only=errors`, or `GET /:kind/:id/errors.csv` to give back to whoever owns the old records.
4. **Submit.** `POST /:kind/:id/submit`, answered with 202. The rows are checked again.
5. **Approve.** Someone else decides with `POST /approvals/:id/decision`. Approving loads everything in one step: all of it, or nothing if any check fails.
6. **Undo**, if needed: `POST /:kind/:id/rollback`. Someone else approves that too.

| Route | Body and notes |
|---|---|
| `GET /` | The kinds the signed-in person may use, with the row limit |
| `GET /:kind` | Earlier imports |
| `POST /:kind` | `fileName`, `source` (where the records come from), `rows[]`, and optionally `mapping` and `controlTotals` |
| `GET /:kind/:id` | `status` is `previewed` `submitted` `committed` `rolled_back` or `discarded`, with row counts and totals |
| `POST /:kind/:id/submit` | `reason`, `skipErrors?`, `differenceReason?` |
| `POST /:kind/:id/rollback` | `reason` |
| `POST /:kind/:id/discard` | Drops a preview that will not be used |

```json
{ "fileName": "balances.csv", "source": "Old fee ledger, closed 31 December",
  "rows": [{ "Reg No": "S-001", "Owing": "1,500.00", "asOf": "2026-12-31" }],
  "mapping": { "columns": { "Reg No": "studentNumber", "Owing": "balance" }, "values": {} },
  "controlTotals": { "amountOwed": 1500, "studentsOwing": 1 } }
```

- **mapping** translates old headings (`columns`) and old codes (`values`, for example `{ "status": { "P": "present" } }`).
- **controlTotals** are the totals of the old system. Fees have `rows` `studentsOwing` `amountOwed` `studentsInCredit` `amountInCredit` `net`; every preview shows the totals of its kind. A difference stops the import unless `differenceReason` explains it, and the approver sees both.

## What each kind does

**Fees.** A balance above zero becomes an invoice brought forward; below zero, credit on the student's account. Both are posted against the ledger account "Opening balances", so the student accounts and the ledger agree. Old invoices and receipts are not copied: `sourceReference` says where to find them. Balances brought forward are left out of billed and collected figures, and shown on their own. Old debts do not set off a wave of overdue notices.

**Grades.** Kept exactly as given, never graded again under the current policy. They count towards standing, credits, prerequisites and graduation, and are marked `imported`. `GET /imports/prior-results?studentId=` lists them. One wrong result is taken out with `POST /imports/prior-results/:id/withdrawal` `{ reason }` and an approval.

**Attendance.** Counts in attendance percentages. It sends no warnings about old absences.

**Staff.** Makes accounts with no role and no password, and sends nothing. Staff set a password through "forgot password" once HR has checked the records, and roles are granted one by one. Someone with a `leftOn` date gets a closed account. Pay and contracts are not imported; enter them in HR, where they are approved.

## When it cannot be undone

A rollback is refused once the records have been used: a payment was set against the balance, a board or transcript relied on the result, or the person signed in. The answer says so, and single mistakes are then corrected in the ordinary way.

## Before the real import

Try it on the staging copy, compare the counts and totals with the old system, and have the College sign them off. See [DEPLOYMENT.md](DEPLOYMENT.md).
