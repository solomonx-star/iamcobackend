# Dashboards and reports API

Everything is under `/api/v1/reporting`, needs `Authorization: Bearer <token>` and answers `{ data }`. Errors are `{ message, errors? }`.

Every formula is in [KPIS.md](KPIS.md). Figures are worked out from the records on each request, so there is no copy that can fall behind.

| Route | Answer |
|---|---|
| `GET /catalogue` | The areas and KPIs the person may see, each with its formula, unit, filters and groupings. Build menus and filter bars from this |
| `GET /overview` | Every area the person may see, for the management home page |
| `GET /dashboards/:area` | `admissions` `academic` `finance` `operations` `marketing` `careers` `quality`. Add `compare=true` for `previousValue`, the same number of days just before |
| `GET /kpis/:code?groupBy=` | One KPI, and its value in each group |
| `GET /registers` | The lists the person may open |
| `GET /registers/:name` | `{ title, columns[{ label, key, type }], rows }` |

## Filters

`from` `to` (from 1 January to today when left out), `campusId` `departmentId` `programmeId` `intakeId` `cohortId` `deliveryMode` `paymentMethod` `status`.

`groupBy`: `campus` `department` `programme` `intake` `cohort` `deliveryMode` `paymentMethod` `status` `source` `campaign` `month`.

## Files

Add `format=csv`, `xlsx` or `pdf` to any route above except the two lists. This needs `reports.export`, and each export is written to the audit trail.

## A KPI

```json
{
  "code": "academic.pass_rate", "area": "academic", "name": "Pass rate", "unit": "percent",
  "formula": "Published results that are a pass ÷ published results with a pass or fail × 100. Each attempt counts.",
  "time": "period", "sources": ["results"], "filters": ["campusId"], "groupBy": ["campus", "month"], "aboutPeople": true,
  "dataAsOf": "2026-11-02T09:14:00.000Z", "value": 71.4, "numerator": 5, "denominator": 7
}
```

`unit` is `count`, `percent`, `money` (SLE), `days`, `hours` or `rating` (out of 5). `dataAsOf` is the last change in the main source, or null when nothing is recorded. `generatedAt` is on the whole answer.

A figure that cannot be given has `value: null`, a code in `unavailable` and a `message` to show. **Never show it as zero.**

| `unavailable` | Meaning |
|---|---|
| `no_data` | Nothing to divide by yet |
| `filter_not_supported` | The figure does not carry one of the chosen filters, listed in `notSupported`. It is not shown unfiltered, because that would look like the filtered figure |
| `outside_your_role` | The person's role is limited to a programme or campus, and this figure cannot be narrowed to it |
| `too_few_people` | Fewer people than `reporting.minimum_group`. When one group is hidden, the next smallest is hidden too |
| `module_not_installed` | The HR, library and procurement tables are not there |

## Who sees what

- One permission for each dashboard: `dashboards.admissions`, and so on. A grant limited to a campus, department, programme or cohort limits every figure in the same way.
- Dashboards hold totals only. Lists of named people are **registers**, and each needs the permission of its own records: `students.read` for the enrolment register, `boards.read` for graduation eligibility, `teaching.read` for students at risk, `ledger.read` for money owed. Opening one is written to the audit trail.
- Confidential helpdesk categories are never counted.

## Settings

| Key | Starting value |
|---|---|
| `reporting.minimum_group` | 5 |
| `reporting.room_hours` | 10 hours a day, Monday to Saturday |

Both are placeholders for management to confirm. Students at risk follow `learning.at_risk`.

## Limits

- History is not stored. Figures marked *Now* cannot be read for a past date, and a past period can change when records are corrected. A completed quality review and a report to a regulator keep their own copy.
- Money received is dated by its receipt; billed, collected and outstanding are dated by the invoice. They answer different questions and will differ.
- To add a KPI, add one line to `src/reporting/kpis.js`, then run `npm run docs:kpis`. A test fails when a KPI has no documented formula.
