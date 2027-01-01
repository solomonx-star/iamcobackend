# Finance and payments

Covers sections 13 and 14 of the brief and the scholarships part of section 18. The code is in `src/finance`; the tables are in migrations `401` to `404`.

**No real payment provider is connected.** Online payment has been tested only with a simulated provider that moves no money. The College has not yet chosen a provider.

## How the money works

1. An approved **fee schedule** bills each matching student once per term. That makes an **invoice** with due dates.
2. A **payment** is recorded. Cash gives a receipt at once. Everything else is `pending` until a second person, or the provider, confirms it.
3. A successful payment makes exactly one **receipt**. The money settles the earliest instalment first. Anything left stays on the student's account and is used by the next invoice.
4. **Credits** (credit note, discount, waiver, write-off, scholarship) reduce an invoice. They are never payments and never count as collected.
5. Every step posts a balanced entry to the **ledger**.

Nothing posted is edited or deleted. Receipts, credits and journals are corrected by a second, opposite record that carries an approval. The database itself enforces this, as well as balanced entries, closed periods, one receipt per payment and legal payment states.

## Conventions

- `/finance` and `/payments` are under `/api/v1` and need `Authorization: Bearer <token>`.
- Answers are `{ data }`, and lists are `{ data, total, page, ... }`. Names are camelCase. Errors are `{ message, errors? }`.
- Amounts are numbers in SLE with at most two decimals. Dates are `YYYY-MM-DD`.
- **202** means "sent to another person". Approvals are decided with `POST /approvals/:id/decision` `{ approve, note }`, never by the person who asked.
- **409** means the action does not fit the current state; the message says why and can be shown to the user.
- Show buttons from `permissions` in `GET /auth/me`. Staff limited to a campus or programme see only its students. Ledger, supplier, budget, bank and report endpoints need a grant that is not limited.
- Uploads are multipart. The file goes in `file`. Where a body has nested lists, send it as JSON text in a field called `data`.

## Endpoints

### For the signed-in student or applicant

| Route | Notes |
|---|---|
| `GET /finance/my/account` | `billed`, `credited`, `finalLiability`, `paid`, `outstanding`, `overdue`, `creditAvailable`, unpaid `instalments`, `holds` |
| `GET /finance/my/statement` `.pdf` | `?from&to` |
| `GET /finance/invoices/:id` `/pdf` | Own invoice, or staff |
| `GET /payments/providers` | Providers that can be offered. Label one with `isSimulated` clearly |
| `POST /payments/checkout` | `{ invoiceId or applicationId, provider, amount?, method?, returnUrl? }`. Send an `Idempotency-Key` header. Open `checkoutUrl` |
| `POST /payments/transfers` | Multipart: `amount`, `reference`, `paidOn`, `file` (proof), `invoiceId?` or `applicationId?`, `method?`, `bankAccountId?` |
| `GET /payments/mine`; `GET /payments/:id` `/proof` | Status and history |
| `POST /payments/:id/check` `/cancel` | `check` asks the provider now. `providerUnavailable: true` means try later |
| `GET /payments/receipts/:id` `/pdf` | Use `receiptId` from the payment |
| `GET, POST /finance/my/refunds` | `{ amount, reason, payeeDetails, paymentId? }` |
| `POST /finance/refunds/:id/cancel` | While still `requested` |
| `GET /finance/scholarships/open` | Includes the notice the brief requires about eligibility, verification, approval and funding |
| `PUT /finance/scholarships/:id/my-application` | Saves a draft: `{ statement, circumstances? }` |
| `POST /finance/scholarship-applications/:id/documents` `submit` `withdraw` | Document is multipart with `type` |
| `GET /finance/my/scholarship-applications` `my/awards`; `GET /finance/awards/:id/letter` `.pdf` | |

After a checkout, show "waiting for confirmation" until `status` is `successful`. Returning from the provider's page proves nothing.

### Fees and student accounts

| Route | Body or filters |
|---|---|
| `GET /finance/fee-types`; `PUT /finance/fee-types/:code` | `{ name, incomeAccountId, isActive }` |
| `GET, POST /finance/schedules`; `GET, PUT .../:id` | `{ name, programmeId?, intakeId?, campusId?, courseId?, academicYearId?, studentCategory?, lines: [{ label, feeType, amount }], instalments?: [{ label?, percent, dueInDays or dueOn }] }`. Percentages add up to 100 |
| `POST .../:id/submit` `retire` | `{ reason }` to submit. An approved schedule cannot be edited |
| `POST .../:id/bill` | `{ termId, studentIds?, preview? }`. Show the preview first |
| `GET /finance/students/:id/account` `statement` `statement.pdf` | |
| `PUT /finance/students/:id/category` | `{ category }` from the setting `fees.student_categories` |
| `GET, POST /finance/invoices` | One-off invoice: `{ studentId, lines, termId?, dueOn?, note? }` |
| `POST /finance/invoices/:id/payment-plan` | `{ instalments: [{ dueOn, amount, label? }], reason }`. Must add up to what is owed |
| `GET, POST /finance/credits`; `POST .../:id/reversal` | `{ invoiceId, kind: credit_note, discount, waiver or write_off, amount, reason }` |
| `POST /finance/penalties/run` | `{ preview? }`. Refused until a policy is set |
| `POST /finance/students/:id/holds`; `POST /finance/holds/:id/release` | `{ services, reason }`; `{ note }`. Refused until a policy is set |
| `GET, POST /finance/refunds`; `POST .../:id/review` `pay` `check` | `{ studentId or paymentId, amount, reason, payeeDetails }`; `{ eligible, note }`; `{ method, reference?, bankAccountId? }` with `method: provider` to return it through the provider |

### Payments, for staff

| Route | Body or filters |
|---|---|
| `GET /payments` | `?status&method&provider&studentId&invoiceId&exception&hasException&awaitingVerification&from&to&search` |
| `POST /payments` | `{ studentId, invoiceId?, amount, method, reference?, bankAccountId?, paidOn?, allowCredit? }`. Cash answers with `receipt`; anything else has `receipt: null` |
| `POST /payments/:id/verification` | `{ approve, note }`. Not by the person who recorded it |
| `POST /payments/:id/accept-amount` | `{ note }`, when the provider reports another amount |
| `GET /payments/unmatched`; `POST .../:id/match` | `{ studentId or applicationId, invoiceId?, note }` |
| `POST /payments/receipts/:id/reversal` | `{ reason }` |
| `GET, PATCH /payments/admin/providers/:code` | System Owner: `{ isEnabled, mode, sandboxEvidence, productionEvidence, bankAccountId }`. Secrets are never stored or shown here |
| `GET, POST /finance/cashier/session`; `POST .../session/close` | `{ openingFloat?, campusId? }`; `{ countedCash, countDetail?, differenceReason? }`. Show the expected amount only after the count |
| `GET /finance/cashier/sessions` `/:id`; `POST .../:id/review` | Someone else reviews |

### Scholarships and sponsors

`GET, POST /finance/scholarships`, `PUT .../:id`, `POST .../:id/status` `{ status: open or closed }`; `GET /finance/scholarship-applications` `/:id`, `PUT .../score` `{ scores: [{ key, score }], note? }`, `POST .../shortlist` `{ eligible, note? }`, `POST .../award` `{ value?, academicYearId?, reason }`; `GET /finance/awards`, `POST .../:id/renewal` `{ academicYearId, conditionsMet, reason }`, `POST .../:id/end`; `GET, POST, PATCH /finance/sponsors`, `GET, POST .../:id/payments`, `POST /finance/sponsor-payments/:id/verification`.

A scheme has `awardType` (`percentage` or `fixed`), `awardValue`, `coveredFeeTypes` (empty means all), `canCombine`, `fundingLimit`, `maxAwards`, `panelSize`, `rubric`, `documents`, `opensAt` and `closesAt`. An award covers only the fees it names and cannot push an invoice below zero. Unless both sides allow combining, it does not stack with another award or discount.

### Accounting

| Area | Routes |
|---|---|
| Accounts | `GET, POST /finance/accounts`; `PATCH .../:id`; `GET .../:id/book`; `GET, POST, PUT /finance/cost-centres` (also projects) |
| Periods | `GET, POST /finance/periods`; `POST .../:id/close` `reopen` |
| Journals | `GET, POST /finance/journals` `{ date, description, lines: [{ accountId, debit or credit, memo?, campusId?, departmentId?, programmeId?, costCentreId? }] }`; `GET .../:id`; `POST .../:id/reversal` |
| Suppliers and orders | `GET, POST, PATCH /finance/suppliers`; `GET, POST /finance/purchase-orders`; `GET .../:id`; `POST .../:id/close` |
| Bills and claims | `POST /finance/bills` `{ supplierId, supplierReference, purchaseOrderId?, billedOn, dueOn?, lines }`; `POST /finance/expense-claims` `{ billedOn, note, lines }` (any member of staff); `GET /finance/expense-accounts` for the form; `GET /finance/my/expense-claims`; `GET /finance/payables` `/:id` `/:id/file`; `POST .../:id/void` |
| Vouchers | `GET, POST /finance/vouchers` `{ payables: [{ payableId, amount }], method, bankAccountId? }`; `POST .../:id/pay` `{ reference }`, `cancel` |
| Budgets | `GET, POST /finance/budgets`; `GET, PUT .../:id`; `POST .../:id/submit` `retire`; `PUT /finance/budget-lines/:id/explanation` |
| Bank | `/finance/bank-accounts/:id/` `statement` (GET, POST lines), `position`, `reconciliations`; `/finance/statement-lines/:id/` `candidates` `match` `unmatch`; `POST /finance/cash-deposits` |
| Provider settlements | `GET /finance/settlements` `/:id`; `POST /finance/settlements/:provider` `{ reference, settledOn, bankAccountId, lines: [{ providerReference, amount, fee? }] }`; `POST .../:id/recheck` `post` |
| Payroll | `GET, POST /finance/payroll/components`; `POST .../:id/retire`; `PUT /finance/payroll/salaries/:id/components`; `GET .../:id/payslip` `.pdf`. Salaries stay on `/salary` |
| Reports | `GET /finance/reports/` `dashboard` `collections` `receivables-ageing` `payables-ageing` `forecast` `trial-balance` `income-expenditure` `cash-flow` `exceptions` |
| Exports | `POST /finance/exports/journals` `{ from, to, format: quickbooks, xero or generic, includeExported? }`; `GET /finance/exports` |

## Payment states

`initiated` → `pending` → `successful`, `failed` or `cancelled`. A successful payment can become `disputed`, `reversed` or `refunded`. Money that arrives after a payment failed or was cancelled is still accepted.

| What goes wrong | What happens |
|---|---|
| The same callback arrives many times | Stored once by event id. One receipt |
| A wrong or old signature | 401, and nothing changes |
| The callback never arrives | `POST /payments/:id/check`, or `npm run jobs`, asks the provider |
| The provider does not answer while a payment starts | It stays `initiated`. Trying again continues the same payment |
| The amount or currency differs | Stays `pending` with `exception`. A person decides on the amount |
| The invoice was paid another way first | The money stays on the account, marked `invoice_already_settled` |
| We cannot tell whose it is | Kept under `/payments/unmatched` |
| The provider takes money back | `disputed`. The receipt is reversed only on approval |
| A refund request gets no answer | Stays `processing`; the job follows it up under the same refund number |

A payment that expired is no longer asked about by the job. If its money turns up later, the callback or the settlement report shows it.

### Adding a real provider

1. Write `src/finance/providers/<code>.js` with the functions listed at the top of `providers/index.js`, and add it to `ADAPTERS`.
2. Add a migration that inserts its row in `payment_providers`.
3. Put its secrets in the environment.
4. Give the provider the address `/api/v1/payments/callbacks/<code>`.
5. Record the sandbox evidence, then the evidence of a small live payment. Only then does `integrationStatus` read `verified_in_production`.

The payer types a PIN or card number only on the provider's own page. No field here accepts one.

### The simulated provider

Set `PAYMENT_SIMULATOR=on`, enable `simulator` as System Owner, start a checkout, then play the payer with `POST /payments/simulator/:providerReference` `{ outcome, amount?, refundNumber?, sendCallback? }`. Its receipts are marked as simulated. It does not run when `NODE_ENV=production`, which is what `npm start` sets.

## How figures are worked out

| Figure | Formula |
|---|---|
| Final liability | billed − credits |
| Outstanding | billed − credits − payments used on invoices. Unused money on account is shown separately |
| Collection rate | payments used ÷ (billed − credits), for invoices issued in the period, as a percentage |
| Overdue and ageing | Unpaid instalments by days past their own due date |
| Forecast | Unpaid instalments by the month they fall due. It is not a prediction |
| Collections by `channel` or `month` | Receipts less reversals, by the date of the receipt. This can differ from collections by programme, which follows the invoice date |
| Budget variance | budget − actual − committed, where committed is approved orders and bills not yet posted |
| Exceptions: `studentAccountsAgainstLedger` | Student accounts compared with the ledger. Anything but 0 needs investigation |
| Exceptions: `receiptSequence` | Receipt numbers issued compared with receipts kept. Anything but 0 is a missing receipt |

Reports with rows take `format=csv` or `format=pdf`. There is no Excel file, but Excel opens the CSV.

## Who approves

| Request | Permission | Starting roles |
|---|---|---|
| Fee schedule, and the fees and fee structures of the original screens | `approve.fee_schedule` | Principal, Finance Manager |
| Balances brought forward from the old books ([IMPORTS.md](IMPORTS.md)) | `approve.journal` | Principal, Finance Manager |
| Credit, credit reversal, payment plan, financial hold | `approve.fee_adjustment` | Principal, Finance Manager |
| Payment reversal | `approve.payment_reversal` | Principal, Finance Manager |
| Refund | `approve.refund` | Principal, Finance Manager. The person who pays it must be someone else |
| Scholarship award and renewal | `approve.scholarship` | Principal |
| Journal, journal reversal, reopening a period | `approve.journal` | Principal, Finance Manager |
| Purchase order, bill, claim, void, voucher | `approve.payable` | Principal, Finance Manager |
| Budget | `approve.budget` | Principal, Finance Manager |
| Payroll component | `approve.payroll_component` | Principal, Finance Manager |

## What the College must decide

| Decision | Setting | Until then |
|---|---|---|
| Payment providers | `payment_providers` | Cash, and transfers that staff verify |
| Whether this system or QuickBooks/Xero holds the official books | `accounting.source_of_truth` | `undecided`. With `external`, manual journals are refused and entries are exported |
| Late payment penalty | `fees.late_penalty` | No penalties |
| What an unpaid balance may block | `fees.hold_policy` | No holds |
| Chart of accounts | `/finance/accounts` | A short starting list, to be reviewed by the accountant |
| Payroll allowances, deductions and statutory rates | `/finance/payroll/components` | None exist |
| Budget control | `budgets.control` | `warn` |
| Refund policy | none | Each request is reviewed by a person |

## Known limits

- **Holds stop three services:** `registration` (new course registrations), `transcript` and `certificate`. A hold on any other service named in the policy is recorded but stops nothing.
- A one-off invoice (`POST /finance/invoices`) bills at once, without a second person. It is audited.
- A salary posts its net amount against "Bank, account not stated", because the template does not record which account paid. Deductions owed to an authority are not posted separately until the College approves its payroll rules.
- The QuickBooks and Xero files follow their published import columns. They have not been loaded into a real account, so check one against the College's own template first. Accounts must exist there with the same names or codes.
- One currency, SLE. A provider report in another currency waits for a person.
- Stock, fixed assets and the wider procurement process are not part of this.
