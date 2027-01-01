// Stores with minimum levels, requisitions, quotations, goods received and matching against bills.
import { grant, ungrant } from '../permissions.js';

const PERMISSIONS = {
  'stock.manage': 'Manage stock items, issue stock and count it',
  'stock.read': 'View stock levels and movements',
  'approve.stock_count': 'Approve stock corrections and write-offs',
  'procurement.manage': 'Record quotations and raise purchase orders from approved requisitions',
  'procurement.read': 'View requisitions, quotations, orders and goods received',
  'goods.receive': 'Record goods received',
  'approve.requisition': 'Approve requisitions for a department',
  'approve.requisition_finance': 'Approve requisitions for finance',
  'approve.requisition_management': 'Approve requisitions for management',
};
const GRANTS = {
  facilities_officer: ['stock.manage', 'stock.read', 'procurement.manage', 'procurement.read', 'goods.receive'],
  librarian: ['stock.manage', 'stock.read', 'goods.receive'],
  hod: ['procurement.read', 'approve.requisition'],
  principal: ['stock.read', 'approve.stock_count', 'procurement.read', 'approve.requisition', 'approve.requisition_management'],
  finance_manager: ['stock.read', 'approve.stock_count', 'procurement.manage', 'procurement.read', 'approve.requisition_finance'],
  auditor: ['stock.read', 'procurement.read'],
};
const SETTINGS = [
  ['stock_item.format', 'STK-{SEQ:5}', 'Stock item code format.'],
  ['stock_issue.format', 'ISS-{YYYY}-{SEQ:5}', 'Stock issue note number format.'],
  ['requisition.format', 'REQ-{YYYY}-{SEQ:5}', 'Requisition number format.'],
  ['goods_receipt.format', 'GRN-{YYYY}-{SEQ:5}', 'Goods received note number format.'],
  ['procurement.approval_steps', { department: 0, finance: 0, management: null }, 'Requisition value in SLE from which each approval is needed, in this order. null means never. At least one must be 0. Starting values for the College to confirm.'],
  ['procurement.quotation_rules', [{ from: 0, quotations: 1 }], 'Quotations needed before ordering, by requisition value in SLE. Starting value for the College to confirm.'],
  ['procurement.matching', 'warn', 'What happens when bills pass the value of the goods received: off, warn or block.'],
];

export const up = async (knex) => {
  await knex.raw(`
CREATE TABLE stock_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code citext NOT NULL UNIQUE,
  name citext NOT NULL UNIQUE CHECK (btrim(name::text) <> ''),
  category text NOT NULL CHECK (category IN ('stationery','learning_material','consumable','spare_part','other')),
  unit text NOT NULL DEFAULT 'each',
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- Kept by the trigger on stock_movements. Only the minimum and the place are set by hand.
CREATE TABLE stock_balances (
  item_id uuid NOT NULL REFERENCES stock_items(id),
  campus_id uuid NOT NULL REFERENCES campuses(id),
  quantity numeric(12,2) NOT NULL DEFAULT 0 CONSTRAINT stock_not_negative CHECK (quantity >= 0),
  minimum_level numeric(12,2) CHECK (minimum_level >= 0),
  place text,
  PRIMARY KEY (item_id, campus_id)
);
CREATE TABLE stock_movements (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  item_id uuid NOT NULL REFERENCES stock_items(id),
  campus_id uuid NOT NULL REFERENCES campuses(id),
  kind text NOT NULL CHECK (kind IN ('opening','purchase','gift','issue','return','transfer_out','transfer_in','count','purchase_reversed')),
  quantity numeric(12,2) NOT NULL CHECK (quantity <> 0),
  balance numeric(12,2) NOT NULL,
  source_type text,
  source_id uuid,
  note text,
  actor_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((quantity < 0) = (kind IN ('issue','transfer_out','purchase_reversed')) OR kind = 'count')
);
CREATE INDEX ON stock_movements (item_id, campus_id, id);
CREATE INDEX ON stock_movements (source_id);
CREATE FUNCTION stock_moves() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO stock_balances (item_id, campus_id) VALUES (NEW.item_id, NEW.campus_id) ON CONFLICT DO NOTHING;
  UPDATE stock_balances SET quantity = quantity + NEW.quantity WHERE item_id = NEW.item_id AND campus_id = NEW.campus_id RETURNING quantity INTO NEW.balance;
  RETURN NEW;
END $$;
CREATE TRIGGER moves BEFORE INSERT ON stock_movements FOR EACH ROW EXECUTE FUNCTION stock_moves();
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON stock_movements FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE stock_issues (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issue_number text NOT NULL UNIQUE,
  campus_id uuid NOT NULL REFERENCES campuses(id),
  department_id uuid REFERENCES departments(id),
  purpose text NOT NULL,
  status text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','issued','declined','cancelled')),
  requested_by uuid NOT NULL REFERENCES users(id),
  decided_by uuid REFERENCES users(id),
  decided_at timestamptz,
  note text,
  acknowledged_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT issued_by_someone_else CHECK (status NOT IN ('issued','declined') OR decided_by <> requested_by)
);
CREATE INDEX ON stock_issues (campus_id, status);
CREATE INDEX ON stock_issues (requested_by);
CREATE TABLE stock_issue_lines (
  issue_id uuid NOT NULL REFERENCES stock_issues(id),
  item_id uuid NOT NULL REFERENCES stock_items(id),
  requested numeric(12,2) NOT NULL CHECK (requested > 0),
  issued numeric(12,2) CHECK (issued BETWEEN 0 AND requested),
  PRIMARY KEY (issue_id, item_id)
);

CREATE TABLE stock_counts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campus_id uuid NOT NULL REFERENCES campuses(id),
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'awaiting_approval' CHECK (status IN ('awaiting_approval','agreed','approved','rejected')),
  counted_by uuid NOT NULL REFERENCES users(id),
  approval_id uuid REFERENCES approval_requests(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'approved' OR approval_id IS NOT NULL)
);
CREATE TABLE stock_count_lines (
  count_id uuid NOT NULL REFERENCES stock_counts(id),
  item_id uuid NOT NULL REFERENCES stock_items(id),
  expected numeric(12,2) NOT NULL,
  counted numeric(12,2) NOT NULL CHECK (counted >= 0),
  note text,
  PRIMARY KEY (count_id, item_id)
);

CREATE TABLE requisitions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  requisition_number text NOT NULL UNIQUE,
  campus_id uuid NOT NULL REFERENCES campuses(id),
  department_id uuid REFERENCES departments(id),
  title text NOT NULL,
  reason text NOT NULL,
  needed_by date,
  estimated_total numeric(14,2) NOT NULL CHECK (estimated_total > 0),
  steps text[] NOT NULL CHECK (cardinality(steps) > 0),
  steps_done int NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'awaiting_approval' CHECK (status IN ('awaiting_approval','approved','rejected','cancelled','closed')),
  close_note text,
  requested_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status NOT IN ('approved','closed') OR steps_done = cardinality(steps))
);
CREATE INDEX ON requisitions (campus_id, status);
CREATE INDEX ON requisitions (requested_by);
CREATE TRIGGER fixed BEFORE UPDATE ON requisitions FOR EACH ROW EXECUTE FUNCTION only_these_change('status', 'steps_done', 'close_note');
CREATE TRIGGER no_delete BEFORE DELETE ON requisitions FOR EACH ROW EXECUTE FUNCTION forbid_delete();
CREATE TABLE requisition_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  requisition_id uuid NOT NULL REFERENCES requisitions(id),
  description text NOT NULL,
  quantity numeric(12,2) NOT NULL CHECK (quantity > 0),
  unit text NOT NULL DEFAULT 'each',
  estimated_price numeric(14,2) NOT NULL CHECK (estimated_price > 0),
  account_id uuid REFERENCES ledger_accounts(id),
  cost_centre_id uuid REFERENCES cost_centres(id),
  stock_item_id uuid REFERENCES stock_items(id),
  asset_category text,
  CHECK (num_nonnulls(stock_item_id, asset_category) <= 1),
  CHECK (asset_category IS NULL OR quantity = trunc(quantity))
);
CREATE INDEX ON requisition_lines (requisition_id);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON requisition_lines FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE quotations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  requisition_id uuid NOT NULL REFERENCES requisitions(id),
  supplier_id uuid NOT NULL REFERENCES suppliers(id),
  reference text,
  quoted_on date NOT NULL,
  valid_until date,
  delivery_days int CHECK (delivery_days >= 0),
  terms text,
  file_id uuid REFERENCES files(id),
  recorded_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  withdrawn_at timestamptz,
  withdrawn_reason text
);
CREATE UNIQUE INDEX one_quotation_per_supplier ON quotations (requisition_id, supplier_id) WHERE withdrawn_at IS NULL;
CREATE TRIGGER fixed BEFORE UPDATE ON quotations FOR EACH ROW EXECUTE FUNCTION only_these_change('withdrawn_at', 'withdrawn_reason');
CREATE TABLE quotation_lines (
  quotation_id uuid NOT NULL REFERENCES quotations(id),
  requisition_line_id uuid NOT NULL REFERENCES requisition_lines(id),
  unit_price numeric(14,2) NOT NULL CHECK (unit_price > 0),
  PRIMARY KEY (quotation_id, requisition_line_id)
);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON quotation_lines FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- What a finance purchase order is for, item by item, so that deliveries can be checked against it.
CREATE TABLE purchase_order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  purchase_order_id uuid NOT NULL REFERENCES purchase_orders(id),
  requisition_line_id uuid NOT NULL REFERENCES requisition_lines(id),
  quotation_id uuid NOT NULL REFERENCES quotations(id),
  quantity numeric(12,2) NOT NULL CHECK (quantity > 0),
  unit_price numeric(14,2) NOT NULL CHECK (unit_price > 0),
  UNIQUE (purchase_order_id, requisition_line_id)
);
CREATE INDEX ON purchase_order_items (requisition_line_id);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON purchase_order_items FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE goods_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  receipt_number text NOT NULL UNIQUE,
  purchase_order_id uuid NOT NULL REFERENCES purchase_orders(id),
  campus_id uuid NOT NULL REFERENCES campuses(id),
  received_on date NOT NULL,
  delivery_note text,
  note text,
  file_id uuid REFERENCES files(id),
  received_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  reversed_at timestamptz,
  reversed_by uuid REFERENCES users(id),
  reversed_reason text,
  CHECK (num_nonnulls(reversed_at, reversed_by, reversed_reason) IN (0, 3))
);
CREATE INDEX ON goods_receipts (purchase_order_id);
CREATE TRIGGER fixed BEFORE UPDATE ON goods_receipts FOR EACH ROW EXECUTE FUNCTION only_these_change('reversed_at', 'reversed_by', 'reversed_reason');
CREATE TRIGGER no_delete BEFORE DELETE ON goods_receipts FOR EACH ROW EXECUTE FUNCTION forbid_delete();
CREATE TABLE goods_receipt_lines (
  receipt_id uuid NOT NULL REFERENCES goods_receipts(id),
  order_item_id uuid NOT NULL REFERENCES purchase_order_items(id),
  accepted numeric(12,2) NOT NULL CHECK (accepted >= 0),
  rejected numeric(12,2) NOT NULL DEFAULT 0 CHECK (rejected >= 0),
  rejected_reason text,
  PRIMARY KEY (receipt_id, order_item_id),
  CHECK (accepted + rejected > 0),
  CHECK (rejected = 0 OR rejected_reason IS NOT NULL)
);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON goods_receipt_lines FOR EACH ROW EXECUTE FUNCTION forbid_change();

ALTER TABLE payables ADD COLUMN match_warning text;
DROP TRIGGER fixed ON payables;
CREATE TRIGGER fixed BEFORE UPDATE ON payables FOR EACH ROW EXECUTE FUNCTION only_these_change('status', 'approval_id', 'budget_warning', 'match_warning');

CREATE VIEW report_low_stock AS
  SELECT b.campus_id, b.item_id, i.name::text AS item, b.quantity, b.minimum_level FROM stock_balances b JOIN stock_items i ON i.id = b.item_id WHERE i.is_active AND b.quantity < b.minimum_level;
CREATE VIEW report_requisitions AS
  SELECT campus_id, department_id, status, count(*) AS requisitions, sum(estimated_total) AS estimated_total FROM requisitions GROUP BY 1, 2, 3;
`);
  await grant(knex, PERMISSIONS, GRANTS);
  await knex('settings').insert(SETTINGS.map(([key, value, description]) => ({ key, value: JSON.stringify(value), description })));
};

export const down = async (knex) => {
  await ungrant(knex, PERMISSIONS);
  await knex('settings').whereIn('key', SETTINGS.map(([k]) => k)).del();
  await knex.raw(`
DROP VIEW report_requisitions, report_low_stock;
DROP TRIGGER fixed ON payables;
CREATE TRIGGER fixed BEFORE UPDATE ON payables FOR EACH ROW EXECUTE FUNCTION only_these_change('status', 'approval_id', 'budget_warning');
ALTER TABLE payables DROP COLUMN match_warning;
DROP TABLE goods_receipt_lines, goods_receipts, purchase_order_items, quotation_lines, quotations, requisition_lines, requisitions, stock_count_lines, stock_counts, stock_issue_lines, stock_issues, stock_movements, stock_balances, stock_items;
DROP FUNCTION stock_moves;
`);
};
