import { body, query } from 'express-validator';
import { SETTING_RULES } from '../controllers/governance.controller.js';
import { given, int, money, num, opt } from '../hr/rules.js';
import { bool, check, date, dateTime, list, oneOf, optDate, optList, optText, optUuid, text, uuid } from '../validators/common.js';

export { filters, reason } from '../hr/rules.js';
const some = (f, max) => body(f).isArray({ min: 1, max }).withMessage(`${f} must list 1 to ${max} entries`);
const first = (isNew, rule) => (isNew ? rule : given(rule));
const when = (rule) => rule.optional({ values: 'null' });
const words = (f, max = 50) => [optList(f, max), text(`${f}.*`, 300)];
const dimsWhere = [uuid('campusId'), optUuid('roomId'), optText('place', 200)];
const CONDITION = ['new', 'good', 'fair', 'poor', 'broken'];
const CATEGORY = ['computer', 'projector', 'lab_equipment', 'camera', 'software_licence', 'furniture', 'vehicle', 'generator', 'network', 'other'];
const PRIORITY = ['low', 'normal', 'high', 'urgent'];
const quantity = (f, min = 0.01) => num(f, min, 9_999_999).bail().custom((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6).withMessage(`${f} can have at most two decimals`);

// Library
export const item = (isNew) => check(given(oneOf('kind', ['book', 'journal', 'thesis', 'audio_visual', 'map', 'other'])), first(isNew, text('title', 500)), ...['subtitle', 'isbn', 'publisher', 'edition', 'language', 'callNumber'].map((f) => optText(f, 300)),
  ...words('authors'), ...words('subjects'), opt(int('publishedYear', 1000, 2200)), optText('description', 5000), given(bool('referenceOnly')));
export const copies = check(some('copies', 200), uuid('copies.*.campusId'), text('copies.*.barcode', 100), optText('copies.*.shelf', 100), given(oneOf('copies.*.condition', CONDITION.slice(0, 4))), opt(money('copies.*.cost', 0)), optDate('copies.*.acquiredOn'));
export const copy = check(given(uuid('campusId')), optText('shelf', 100), given(oneOf('condition', CONDITION.slice(0, 4))), given(oneOf('status', ['in_use', 'repair', 'lost', 'withdrawn'])), opt(money('cost', 0)));
export const issue = check(text('barcode', 100), uuid('personId'), optDate('dueOn'));
const back = [oneOf('outcome', ['returned', 'damaged', 'lost']), given(oneOf('condition', CONDITION.slice(0, 4))), opt(money('charge')), optText('note')];
export const closeLoan = check(...back);
export const returned = check(text('barcode', 100), ...back);
export const reservation = check(uuid('campusId'), given(uuid('personId')));
export const digital = (isNew) => check(first(isNew, text('title', 300)), optText('description', 5000), optText('provider', 200), body('url').optional({ values: 'null' }).isURL({ protocols: ['https', 'http'], require_protocol: true }).withMessage('url must be a web address'),
  first(isNew, text('licence', 300)), optText('licenceNote'), optList('openTo', 2), given(oneOf('openTo.*', ['student', 'staff'])), optList('programmeIds', 100), given(uuid('programmeIds.*')), opt(int('namedUsers', 1, 1_000_000)), optDate('startsOn'), optDate('expiresOn'), optUuid('campusId'));

// Stocktakes of copies and assets
export const campus = check(uuid('campusId'));
export const scans = check(some('scans', 1000), text('scans.*.code', 100), optText('scans.*.condition', 20), optText('scans.*.note', 500));
export const closeStocktake = check(given(bool('markMissingLost')));

// Assets and equipment
export const asset = (isNew) => check(first(isNew, text('name', 300)), first(isNew, oneOf('category', CATEGORY)), first(isNew, uuid('campusId')), ...['brand', 'model', 'serialNumber', 'place'].map((f) => optText(f, 200)), ...(isNew ? [given(text('assetTag', 50))] : [given(oneOf('status', ['in_store', 'in_use', 'repair', 'lost']))]),
  optUuid('departmentId'), optUuid('roomId'), optUuid('supplierId'), optUuid('purchaseOrderId'), optUuid('equipmentId'), given(oneOf('condition', CONDITION)), optDate('acquiredOn'), opt(money('cost', 0)), optDate('warrantyUntil'), optDate('licenceExpiresOn'),
  opt(int('licenceSeats', 1, 1_000_000)), optText('licenceKey'), optText('note'));
export const give = check(uuid('userId'), optText('note'));
export const takeBack = check(oneOf('condition', CONDITION), optText('note'));
export const disposal = check(oneOf('method', ['sold', 'donated', 'scrapped', 'stolen', 'returned_to_supplier']), opt(money('proceeds', 0)), text('reason'));
export const free = check(query('campusId').isUUID().withMessage('Invalid campusId'), ...['startsAt', 'endsAt'].map((f) => query(f).isISO8601().withMessage(`${f} must be a date and time`)));
export const booking = check(uuid('equipmentId'), given(int('quantity', 1, 1000)), text('purpose', 500), dateTime('startsAt'), dateTime('endsAt'), given(uuid('userId')));
export const decision = check(bool('approve'), optText('note'));
export const handOver = check(optList('assetIds', 1000), given(uuid('assetIds.*')));
export const bringBack = check(optList('assets', 1000), uuid('assets.*.assetId'), oneOf('assets.*.condition', CONDITION), optText('note'));

// Maintenance and incidents
export const fault = check(...dimsWhere, optUuid('assetId'), oneOf('kind', ['building', 'electrical', 'plumbing', 'furniture', 'it', 'equipment', 'cleaning', 'security', 'other']), text('title', 300), text('description', 5000), given(oneOf('priority', PRIORITY)));
export const triage = check(given(oneOf('status', ['accepted', 'declined'])), given(oneOf('priority', PRIORITY)), given(date('dueOn')), optText('note'), body().custom((b) => b && ['status', 'priority', 'dueOn'].some((k) => b[k])).withMessage('Nothing to update'));
const doer = [optUuid('assignedTo'), optUuid('supplierId')];
export const order = check(optUuid('requestId'), optUuid('campusId'), optUuid('roomId'), optUuid('assetId'), body('title').if(body('requestId').not().exists({ values: 'null' })).isString().trim().notEmpty().withMessage('title is required without a request'), optText('instructions', 5000), ...doer, optUuid('purchaseOrderId'), optDate('dueOn'));
export const orderUpdate = check(given(text('title', 300)), optText('instructions', 5000), ...doer, optUuid('purchaseOrderId'), optDate('dueOn'));
export const note = check(optText('note'));
export const complete = check(text('completionNote', 5000), optText('noEvidenceReason'));
export const verify = check(bool('accept'), optText('note'), given(oneOf('assetCondition', CONDITION)));
export const cost = check(oneOf('kind', ['labour', 'materials', 'supplier', 'other']), text('description', 500), money('amount'), optUuid('payableId'));
export const schedule = (isNew) => check(...(isNew ? [uuid('campusId')] : []), first(isNew, text('title', 300)), optText('instructions', 5000), optUuid('roomId'), optUuid('assetId'), first(isNew, int('every', 1, 1000)), first(isNew, oneOf('unit', ['day', 'week', 'month'])), first(isNew, date('nextDueOn')),
  given(int('leadDays', 0, 365)), ...doer, given(bool('isActive')));
export const incident = check(uuid('campusId'), optText('place', 200), dateTime('occurredAt'), oneOf('kind', ['injury', 'fire', 'theft', 'security', 'safety', 'damage', 'other']), oneOf('severity', ['minor', 'serious', 'critical']), text('description', 20_000), optText('peopleInvolved', 5000), optText('immediateAction', 5000));
export const investigation = check(optUuid('investigatorId'), optText('findings', 20_000), optText('correctiveAction', 20_000), given(oneOf('severity', ['minor', 'serious', 'critical'])), optUuid('maintenanceRequestId'), given(bool('close')));

// Stores
const STOCK = ['stationery', 'learning_material', 'consumable', 'spare_part', 'other'];
export const stockItem = (isNew) => check(...(isNew ? [given(text('code', 50))] : []), first(isNew, text('name', 200)), first(isNew, oneOf('category', STOCK)), given(text('unit', 50)), given(bool('isActive')));
export const level = check(uuid('campusId'), opt(quantity('minimumLevel', 0)), optText('place', 200));
export const movement = check(oneOf('kind', ['opening', 'gift', 'return', 'transfer']), uuid('itemId'), uuid('campusId'), optUuid('toCampusId'), quantity('quantity'), text('note', 500));
export const stockRequest = check(uuid('campusId'), optUuid('departmentId'), text('purpose', 500), some('lines', 100), uuid('lines.*.itemId'), quantity('lines.*.quantity'));
export const stockDecision = check(bool('approve'), optList('lines', 100), uuid('lines.*.itemId'), quantity('lines.*.quantity', 0), optText('note'));
export const count = check(uuid('campusId'), text('reason', 500), some('lines', 1000), uuid('lines.*.itemId'), quantity('lines.*.counted', 0), optText('lines.*.note', 500));

// Purchasing
export const requisition = check(uuid('campusId'), optUuid('departmentId'), text('title', 300), text('reason'), optDate('neededBy'), some('lines', 200), text('lines.*.description', 300), quantity('lines.*.quantity'), given(text('lines.*.unit', 50)), money('lines.*.estimatedPrice'),
  optUuid('lines.*.accountId'), optUuid('lines.*.costCentreId'), optUuid('lines.*.stockItemId'), when(oneOf('lines.*.assetCategory', CATEGORY)));
export const quotation = check(uuid('supplierId'), optText('reference', 200), date('quotedOn'), optDate('validUntil'), opt(int('deliveryDays', 0, 3650)), optText('terms', 5000), some('lines', 200), uuid('lines.*.requisitionLineId'), money('lines.*.unitPrice'));
export const purchase = check(uuid('quotationId'), given(list('lines', 200)), uuid('lines.*.requisitionLineId'), optUuid('lines.*.accountId'), optText('choiceReason'), optText('exceptionReason'), optText('note'));
export const receipt = check(optDate('receivedOn'), optText('deliveryNote', 200), optText('note'), some('lines', 200), uuid('lines.*.orderItemId'), quantity('lines.*.accepted', 0), given(quantity('lines.*.rejected', 0)), optText('lines.*.rejectedReason', 500),
  optList('lines.*.serialNumbers', 500), given(text('lines.*.serialNumbers.*', 200)), opt(int('lines.*.warrantyMonths', 1, 240)));

const whole = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const amount = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const only = (v, keys) => v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === keys.length && keys.every((k) => k in v);
Object.assign(SETTING_RULES, {
  'library.loan_rules': (v) => only(v, ['student', 'staff']) && Object.values(v).every((r) => only(r, ['days', 'maxLoans', 'maxRenewals']) && whole(r.days, 1, 365) && whole(r.maxLoans, 0, 1000) && whole(r.maxRenewals, 0, 100)),
  'library.fine_per_day': (v) => v === null || (amount(v) && v > 0),
  'library.fine_maximum': (v) => v === null || (amount(v) && v > 0),
  'library.hold_days': (v) => whole(v, 1, 60),
  'library.reminder_days': (v) => Array.isArray(v) && v.length <= 20 && v.every((d) => whole(d, -60, 365)),
  'library.block_when_overdue': (v) => typeof v === 'boolean',
  'equipment.students_can_book': (v) => typeof v === 'boolean',
  'equipment.longest_booking_days': (v) => whole(v, 1, 365),
  'maintenance.target_days': (v) => only(v, PRIORITY) && Object.values(v).every((d) => whole(d, 0, 365)),
  'procurement.approval_steps': (v) => only(v, ['department', 'finance', 'management']) && Object.values(v).every((a) => a === null || amount(a)) && Object.values(v).includes(0),
  'procurement.quotation_rules': (v) => Array.isArray(v) && v.length <= 10 && v.every((r) => only(r, ['from', 'quotations']) && amount(r.from) && whole(r.quotations, 0, 10)),
  'procurement.matching': (v) => ['off', 'warn', 'block'].includes(v),
});
