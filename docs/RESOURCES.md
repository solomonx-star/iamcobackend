# Library, assets, maintenance, stores and purchasing

Covers section 15 of the brief. The code is in `src/resources`; the tables are in migrations `502` to `504`. Suppliers, purchase orders, bills and payments are finance's own records: see [FINANCE.md](FINANCE.md).

## Conventions

Paths are under `/api/v1`. Answers are `{ data }`; lists with pages add `total`, `page`, `limit` and `totalPages`. Names are camelCase, dates `YYYY-MM-DD`, times ISO 8601, amounts SLE. **202** means another person must approve it, with `POST /approvals/:id/decision`. **409** messages can be shown to the user. In the tables, `?` marks an optional field.

Routes marked **file** accept `multipart/form-data`, with the file in `file` and the JSON body as text in `data`. Without a file, send ordinary JSON.

A grant can be limited to a campus. Records of another campus look as if they do not exist (404). Show buttons from `permissions` in `GET /auth/me`.

## Roles

`facilities_officer` (Facilities and Procurement Officer) is new.

| Permission | Given to |
|---|---|
| `library.manage` | Librarian |
| `library.read` | Librarian, Principal, Auditor |
| `assets.manage` | Librarian, Facilities Officer |
| `assets.read` | also Principal, Finance Manager, IT Support, Auditor |
| `maintenance.manage` | Facilities Officer |
| `maintenance.read` | also Principal, Finance Manager, Auditor |
| `incidents.manage` | Principal |
| `stock.manage`, `goods.receive` | Librarian, Facilities Officer |
| `stock.read` | also Principal, Finance Manager, Auditor |
| `procurement.manage` | Facilities Officer, Finance Manager |
| `procurement.read` | also Head of Department, Principal, Auditor |

## Library

| Method and path | Who | Body or query |
|---|---|---|
| `GET /library/items` | anyone signed in | `search` (title, author, subject, ISBN, call number), `kind`, `campusId`, `available=true`. Each has `copies` and `available` |
| `GET /library/items/:id` | anyone signed in | Copies, where they are, when they are due back, `peopleWaiting` |
| `POST /library/items`, `PATCH .../:id`, `POST .../:id/withdraw` | manage | `title`, `kind?`, `subtitle?`, `authors?`, `isbn?`, `publisher?`, `publishedYear?`, `edition?`, `language?`, `subjects?`, `callNumber?`, `description?`, `referenceOnly?` |
| `POST /library/items/:id/copies` | manage | `copies: [{ campusId, barcode, shelf?, condition?, cost?, acquiredOn? }]` |
| `PATCH /library/copies/:id` | manage | `campusId?`, `shelf?`, `condition?`, `status?` (`in_use`, `repair`, `lost`, `withdrawn`), `cost?` |
| `GET /library/me` | borrower | Loans, reservations, charges, history |
| `GET /library/borrowers`, `/:id` | manage | `search`: name, student number, employee id or email. `:id` is the `personId` |
| `GET /library/loans` | read | `status` (`open`, `overdue`, `closed`), `campusId` |
| `POST /library/loans` | manage | `barcode`, `personId`, `dueOn?` |
| `POST /library/loans/return` | manage | `barcode`, `outcome` (`returned`, `damaged`, `lost`), `condition?`, `charge?`, `note?`. `keepFor` says whose turn it is |
| `POST /library/loans/:id/close` | manage | The same without `barcode` |
| `POST /library/loans/:id/renew` | borrower, manage | |
| `POST /library/items/:id/reservations` | borrower, manage | `campusId`, `personId?` |
| `GET /library/reservations`, `POST .../:id/cancel` | read; borrower, manage | `status` |
| `GET /library/charges` | read, `fees.manage` | `status` (`due`, `billed`, `waived`) |
| `POST /library/charges/:id/bill` | `fees.manage` | Puts a student's charge on an ordinary invoice |
| `POST /library/charges/:id/waiver` | manage | `reason`. 202 |
| `GET /library/digital` | anyone signed in | Only what the licence opens to this person. `all=true` lists everything for the library |
| `POST /library/digital/:id/open`, `GET .../:id/file` | as above | Returns the `url`, or `isFile`. Each opening is counted |
| `POST /library/digital`, `PATCH .../:id`, `POST .../:id/withdraw` (**file**) | manage | `title`, `licence`, `url` or file, `openTo?` (`student`, `staff`), `programmeIds?`, `campusId?`, `namedUsers?`, `startsOn?`, `expiresOn?`, `provider?`, `description?`, `licenceNote?` |
| `DELETE /library/digital/:id/users/:userId` | manage | Frees a place on a licence with named users |
| `GET /library/report` | read | Copies, on loan and overdue by campus |

Reservations are only for items with no copy on the shelf. A returned copy is kept for the person who has waited longest.

### Stocktakes, for the library and for assets

`/library/stocktakes` and `/assets/stocktakes` work alike: `POST /` `{ campusId }`, `POST /:id/scans` `{ scans: [{ code, condition?, note? }] }` (barcode or asset tag, safe to send twice), `GET /:id` (expected, found, missing, unexpected), `POST /:id/close` `{ markMissingLost? }`, `GET /`.

## Assets and equipment

| Method and path | Who | Body or query |
|---|---|---|
| `GET /assets`, `/assets/export.csv` | read | `search`, `campusId`, `departmentId`, `roomId`, `custodianId`, `category`, `condition`, `status`, `equipmentId` |
| `GET /assets/:id` | read, holder | With history, custody and maintenance cost |
| `POST /assets`, `PATCH /assets/:id` | manage | `name`, `category`, `campusId`, `assetTag?` (new only), `brand?`, `model?`, `serialNumber?`, `departmentId?`, `roomId?`, `place?`, `condition?`, `status?` (change only), `supplierId?`, `purchaseOrderId?`, `acquiredOn?`, `cost?`, `warrantyUntil?`, `licenceExpiresOn?`, `licenceSeats?`, `licenceKey?`, `equipmentId?`, `note?` |
| `GET /assets/:id/licence-key` | manage | Stored encrypted; each reading is recorded |
| `POST /assets/:id/give`, `/take-back` | manage | `userId`, `note?`; `condition`, `note?` |
| `GET /assets/me`, `POST /assets/:id/acknowledge` | holder | |
| `POST /assets/:id/disposal` | manage | `method` (`sold`, `donated`, `scrapped`, `stolen`, `returned_to_supplier`), `proceeds?`, `reason`. 202 |
| `GET /equipment/availability` | may book | `campusId`, `startsAt`, `endsAt` |
| `POST /equipment/bookings` | staff; students if allowed | `equipmentId`, `quantity?`, `purpose`, `startsAt`, `endsAt`, `userId?` (manage) |
| `GET /equipment/bookings/me`, `POST .../:id/cancel` | borrower | |
| `GET /equipment/bookings` | read | `status` (also `overdue`), `campusId`, `equipmentId`, `from`, `to` |
| `POST /equipment/bookings/:id/decision`, `/hand-over`, `/return` | manage | `approve`, `note?`; `assetIds`; `assets: [{ assetId, condition }]`, `note?` |

Categories: `computer`, `projector`, `lab_equipment`, `camera`, `software_licence`, `furniture`, `vehicle`, `generator`, `network`, `other`. Conditions: `new`, `good`, `fair`, `poor`, `broken`.

**One pool for classes and bookings.** Equipment is the timetable's own list (`/timetable/equipment`). Link assets to it with `equipmentId`; its quantity then follows the number of working assets. Something that comes back `broken` leaves the pool and opens a maintenance request.

## Maintenance and incidents

| Method and path | Who | Body or query |
|---|---|---|
| `POST /maintenance/requests` (**file**) | staff, students | `campusId`, `kind` (`building`, `electrical`, `plumbing`, `furniture`, `it`, `equipment`, `cleaning`, `security`, `other`), `title`, `description`, `priority?` (`low`, `normal`, `high`, `urgent`; urgent is for staff), `roomId?`, `place?`, `assetId?` |
| `GET /maintenance/requests/me`, `/:id`, `/:id/file`, `POST /:id/cancel` | reporter | |
| `GET /maintenance/requests`, `PATCH .../:id` | read; manage | `status`, `priority`, `kind`, `campusId`, `assetId`, `overdue=true`; `status?` (`accepted`, `declined`), `priority?`, `dueOn?`, `note?` |
| `POST /maintenance/work-orders`, `PATCH .../:id` | manage | `requestId` or `campusId` and `title`, `instructions?`, `assignedTo?` or `supplierId?`, `purchaseOrderId?`, `dueOn?`, `roomId?`, `assetId?` |
| `GET /maintenance/work-orders/me`, `/:id` | assignee | |
| `GET /maintenance/work-orders` | read | `status`, `campusId`, `supplierId`, `assetId`, `overdue=true` |
| `POST .../:id/start`, `/evidence` (form: `file`, `note?`), `/complete`; `GET .../:id/evidence/:evidenceId` | assignee, manage | `completionNote`, `noEvidenceReason?` |
| `POST .../:id/verify` | reporter or manage, never whoever completed it | `accept`, `note?`, `assetCondition?` |
| `POST .../:id/cancel`, `/costs` | manage | `reason`; `kind` (`labour`, `materials`, `supplier`, `other`), `description`, `amount`, `payableId?` (the supplier's bill) |
| `GET, POST /maintenance/schedules`, `PATCH .../:id` | read; manage | `campusId`, `title`, `every`, `unit` (`day`, `week`, `month`), `nextDueOn`, `leadDays?`, `assignedTo?` or `supplierId?`, `isActive?`. A work order opens by itself before each date |
| `GET /maintenance/costs` | read | `from`, `to` |
| `POST /incidents` (**file**) | staff, students | `campusId`, `occurredAt`, `kind` (`injury`, `fire`, `theft`, `security`, `safety`, `damage`, `other`), `severity` (`minor`, `serious`, `critical`), `description`, `place?`, `peopleInvolved?`, `immediateAction?` |
| `GET /incidents/me`, `/:id`, `/:id/file` | reporter, investigator | The reporter does not see the findings |
| `GET /incidents`, `PATCH /incidents/:id` | `incidents.manage`, investigator | `investigatorId?`, `findings?`, `correctiveAction?`, `severity?`, `maintenanceRequestId?`, `close?` |

Costs on a work order are for reporting. Money moves only through finance.

## Stores

| Method and path | Who | Body or query |
|---|---|---|
| `GET /stores/items` | anyone signed in | `search`, `category`, `all=true` |
| `POST /stores/items`, `PATCH .../:id` | manage | `name`, `category` (`stationery`, `learning_material`, `consumable`, `spare_part`, `other`), `unit?`, `code?`, `isActive?` |
| `PUT /stores/items/:id/level` | manage | `campusId`, `minimumLevel?`, `place?` |
| `GET /stores/balances`, `/movements` | read | `campusId`, `category`, `search`, `low=true`; `itemId`, `kind`, `from`, `to` |
| `POST /stores/movements` | manage | `kind` (`opening`, `gift`, `return`, `transfer`), `itemId`, `campusId`, `toCampusId?`, `quantity`, `note` |
| `POST /stores/requests` | staff | `campusId`, `departmentId?`, `purpose`, `lines: [{ itemId, quantity }]` |
| `GET /stores/requests/me`, `/:id`, `POST /:id/cancel`, `/:id/acknowledge` | requester | |
| `GET /stores/requests`, `POST .../:id/decision` | read; manage | `approve`, `lines?` to issue less, `note?`. Gives the issue note |
| `GET, POST /stores/counts`, `GET .../:id` | read; manage | `campusId`, `reason`, `lines: [{ itemId, counted, note? }]`. Differences wait for approval. Write-offs are counts too |

## Purchasing

1. A member of staff sends a **requisition**. It passes each approval step its value needs, a different person each time.
2. The buyer records **quotations** and compares them.
3. The buyer raises a **purchase order** from one quotation. Finance approves it as it does any order.
4. Someone other than the buyer **receives** the goods. Stock lines go into the stores; asset lines are registered and tagged.
5. Finance enters the **bill** and pays it. Each bill is compared with what was delivered.

| Method and path | Who | Body or query |
|---|---|---|
| `POST /procurement/requisitions` | staff | `campusId`, `departmentId?`, `title`, `reason`, `neededBy?`, `lines: [{ description, quantity, unit?, estimatedPrice, accountId?, costCentreId?, stockItemId? or assetCategory? }]`. 202. `waitingFor` names the next step |
| `GET /procurement/requisitions/me`, `/:id`, `POST /:id/cancel` | requester | |
| `GET /procurement/requisitions` | read | `status`, `campusId`, `departmentId`, `search`, `toOrder=true` |
| `POST /procurement/requisitions/:id/close` | manage | `reason` |
| `GET /procurement/suppliers` | manage | `search`. Without payment details; finance adds suppliers |
| `POST /procurement/requisitions/:id/quotations` (**file**) | manage | `supplierId`, `quotedOn`, `validUntil?`, `deliveryDays?`, `reference?`, `terms?`, `lines: [{ requisitionLineId, unitPrice }]` |
| `GET /procurement/requisitions/:id/comparison` | read | Prices side by side, lowest marked, quotations needed and recorded |
| `GET /procurement/quotations/:id/file`, `POST .../:id/withdraw` | read; manage | `reason` |
| `POST /procurement/requisitions/:id/orders` | manage | `quotationId`, `lines?: [{ requisitionLineId, accountId? }]`, `choiceReason?` (needed if another is cheaper), `exceptionReason?` (needed with too few quotations), `note?`. 202. Both reasons are shown to the approver |
| `GET /procurement/orders`, `/:id` | read, `goods.receive` | `status`, `campusId`. One order shows items, receipts, bills and `match`: `ordered`, `received`, `billed`, `paid`, `complete`, `matched` |
| `POST /procurement/orders/:id/receipts` (**file**) | `goods.receive`, never the buyer | `lines: [{ orderItemId, accepted, rejected?, rejectedReason?, serialNumbers?, warrantyMonths? }]`, `receivedOn?`, `deliveryNote?`, `note?` |
| `GET /procurement/receipts/:id/file`, `POST .../:id/reverse` | `goods.receive` | `reason`. Not for receipts that registered assets |

In finance, a bill now carries `matchWarning` when it passes the value of the goods received.

## Who approves

| Step | Who |
|---|---|
| Requisition, department | Head of Department, Principal |
| Requisition, finance | Finance Manager |
| Requisition, management | Principal |
| Purchase order, bill, payment | See [FINANCE.md](FINANCE.md#who-approves) |
| Stock correction or write-off | Principal, Finance Manager |
| Disposing of an asset | Principal, Finance Manager |
| Cancelling a library charge | Principal, Finance Manager |

Nobody approves what they asked for.

## What the College must decide

All of these are in `/settings`. The values are starting points, not College policy.

| Setting | Starting value |
|---|---|
| `procurement.approval_steps` | Department and finance from SLE 0; management never |
| `procurement.quotation_rules` | One quotation at any value |
| `procurement.matching` | `warn`; can be `off` or `block` |
| `library.loan_rules` | Students 14 days, 3 loans, 1 renewal; staff 28 days, 10 loans, 2 renewals |
| `library.fine_per_day`, `library.fine_maximum` | **No fines** |
| `library.hold_days`, `library.reminder_days`, `library.block_when_overdue` | 3 days; 2 days before, then 1, 7, 14 and 30 days after; yes |
| `maintenance.target_days` | Urgent 1, high 3, normal 14, low 30 |
| `equipment.students_can_book`, `equipment.longest_booking_days` | No; 7 |

## Known limits

- No depreciation: the register keeps cost, and the ledger does not post asset values or disposals.
- Stock is counted in quantities, not valued.
- Orders finance makes directly have no items, so they cannot be received or matched here.
- A charge to a member of staff can be waived but not billed.
- No catalogue import (MARC, Z39.50) and no barcode or label printing. Scanners that type the code work.
- For a larger collection, Koha is the open-source library system to consider; this module does not connect to it.
