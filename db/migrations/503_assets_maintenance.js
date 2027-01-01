// Asset register, custody, equipment booking, campus maintenance and incidents.
import { grant, ungrant } from '../permissions.js';

const PERMISSIONS = {
  'assets.manage': 'Manage the asset register, custody, equipment bookings and asset stocktakes',
  'assets.read': 'View the asset register',
  'approve.asset_disposal': 'Approve disposing of an asset',
  'maintenance.manage': 'Manage maintenance requests, work orders and schedules',
  'maintenance.read': 'View maintenance work and costs',
  'incidents.manage': 'Read and investigate incident reports',
};
const GRANTS = {
  librarian: ['assets.manage', 'assets.read'],
  facilities_officer: ['assets.manage', 'assets.read', 'maintenance.manage', 'maintenance.read', 'rooms.book'],
  principal: ['assets.read', 'approve.asset_disposal', 'maintenance.read', 'incidents.manage'],
  finance_manager: ['assets.read', 'approve.asset_disposal', 'maintenance.read'],
  it_support: ['assets.read'],
  auditor: ['assets.read', 'maintenance.read'],
};
const SETTINGS = [
  ['asset.format', 'IAM-{YYYY}-{SEQ:5}', 'Asset tag format.'],
  ['maintenance.format', 'MNT-{YYYY}-{SEQ:5}', 'Maintenance request number format.'],
  ['work_order.format', 'WO-{YYYY}-{SEQ:5}', 'Work order number format.'],
  ['incident.format', 'INC-{YYYY}-{SEQ:4}', 'Incident report number format.'],
  ['equipment.students_can_book', false, 'Whether students may ask for equipment themselves.'],
  ['equipment.longest_booking_days', 7, 'Longest single equipment booking, in days.'],
  ['maintenance.target_days', { urgent: 1, high: 3, normal: 14, low: 30 }, 'Days to finish a request, by priority. Starting values for the College to confirm.'],
];

export const up = async (knex) => {
  await knex.raw(`
CREATE TABLE assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  asset_tag citext NOT NULL UNIQUE,
  name text NOT NULL CHECK (btrim(name) <> ''),
  category text NOT NULL CHECK (category IN ('computer','projector','lab_equipment','camera','software_licence','furniture','vehicle','generator','network','other')),
  brand text,
  model text,
  serial_number text,
  campus_id uuid NOT NULL REFERENCES campuses(id),
  department_id uuid REFERENCES departments(id),
  room_id uuid REFERENCES rooms(id),
  place text,
  custodian_id uuid REFERENCES users(id),
  condition text NOT NULL DEFAULT 'good' CHECK (condition IN ('new','good','fair','poor','broken')),
  status text NOT NULL DEFAULT 'in_store' CHECK (status IN ('in_store','in_use','repair','lost','disposed')),
  supplier_id uuid REFERENCES suppliers(id),
  purchase_order_id uuid REFERENCES purchase_orders(id),
  acquired_on date,
  cost numeric(14,2) CHECK (cost >= 0),
  warranty_until date,
  licence_expires_on date,
  licence_seats int CHECK (licence_seats > 0),
  licence_key_encrypted text,
  equipment_id uuid REFERENCES equipment(id),
  note text,
  disposal_approval_id uuid REFERENCES approval_requests(id),
  disposed_on date,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'disposed') = (disposed_on IS NOT NULL) AND (status <> 'disposed' OR disposal_approval_id IS NOT NULL))
);
CREATE UNIQUE INDEX one_serial ON assets (lower(serial_number)) WHERE status <> 'disposed';
CREATE INDEX ON assets (campus_id, category);
CREATE INDEX ON assets (custodian_id);
CREATE INDEX ON assets (equipment_id);
CREATE TRIGGER touch BEFORE UPDATE ON assets FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER no_delete BEFORE DELETE ON assets FOR EACH ROW EXECUTE FUNCTION forbid_delete();
CREATE TRIGGER gone BEFORE UPDATE ON assets FOR EACH ROW WHEN (OLD.status = 'disposed') EXECUTE FUNCTION forbid_change();

-- Everything that ever happened to an asset, in order.
CREATE TABLE asset_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  asset_id uuid NOT NULL REFERENCES assets(id),
  kind text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}',
  cost numeric(14,2),
  actor_id uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON asset_events (asset_id, id);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON asset_events FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TABLE asset_custody (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  asset_id uuid NOT NULL REFERENCES assets(id),
  user_id uuid NOT NULL REFERENCES users(id),
  given_by uuid NOT NULL REFERENCES users(id),
  given_at timestamptz NOT NULL DEFAULT now(),
  condition_out text NOT NULL,
  acknowledged_at timestamptz,
  returned_at timestamptz,
  returned_to uuid REFERENCES users(id),
  condition_in text,
  note text,
  CHECK ((returned_at IS NULL) = (condition_in IS NULL))
);
CREATE UNIQUE INDEX one_custodian ON asset_custody (asset_id) WHERE returned_at IS NULL;
CREATE INDEX ON asset_custody (user_id) WHERE returned_at IS NULL;

-- ---- Equipment booking, on the same pools the timetable uses ----
CREATE TABLE equipment_bookings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  equipment_id uuid NOT NULL REFERENCES equipment(id),
  quantity int NOT NULL DEFAULT 1 CHECK (quantity > 0),
  user_id uuid NOT NULL REFERENCES users(id),
  purpose text NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','confirmed','collected','returned','declined','cancelled')),
  decided_by uuid REFERENCES users(id),
  note text,
  collected_at timestamptz,
  issued_by uuid REFERENCES users(id),
  returned_at timestamptz,
  returned_to uuid REFERENCES users(id),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  CHECK ((status = 'returned') = (returned_at IS NOT NULL)),
  CHECK (status NOT IN ('collected','returned') OR collected_at IS NOT NULL)
);
CREATE INDEX ON equipment_bookings (equipment_id, starts_at);
CREATE INDEX ON equipment_bookings (user_id);
CREATE TABLE equipment_booking_assets (
  booking_id uuid NOT NULL REFERENCES equipment_bookings(id),
  asset_id uuid NOT NULL REFERENCES assets(id),
  condition_out text NOT NULL,
  condition_in text,
  PRIMARY KEY (booking_id, asset_id)
);

-- Classes and bookings draw on one pool. Checked at commit, so neither module can take more than there is.
-- Equipment not brought back in time still counts as out.
CREATE FUNCTION equipment_in_use(item uuid, s timestamptz, e timestamptz) RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT coalesce(max(busy), 0) FROM (
    SELECT (SELECT coalesce(sum(q.quantity), 0) FROM session_equipment q JOIN class_sessions x ON x.id = q.session_id
             WHERE q.equipment_id = item AND x.status <> 'cancelled' AND x.starts_at <= t.at AND x.ends_at > t.at)
         + (SELECT coalesce(sum(b.quantity), 0) FROM equipment_bookings b
             WHERE b.equipment_id = item AND b.status IN ('requested','confirmed','collected') AND b.starts_at <= t.at
               AND CASE WHEN b.status = 'collected' THEN greatest(b.ends_at, now()) ELSE b.ends_at END > t.at) AS busy
      FROM (SELECT s AS at
            UNION SELECT x.starts_at FROM session_equipment q JOIN class_sessions x ON x.id = q.session_id WHERE q.equipment_id = item AND x.status <> 'cancelled' AND x.starts_at > s AND x.starts_at < e
            UNION SELECT b.starts_at FROM equipment_bookings b WHERE b.equipment_id = item AND b.status IN ('requested','confirmed','collected') AND b.starts_at > s AND b.starts_at < e) t) peaks
$$;
CREATE FUNCTION assert_equipment(item uuid, s timestamptz, e timestamptz) RETURNS void LANGUAGE plpgsql AS $$
DECLARE pool equipment;
BEGIN
  SELECT * INTO pool FROM equipment WHERE id = item FOR UPDATE;
  IF equipment_in_use(item, s, e) > pool.quantity THEN
    RAISE EXCEPTION 'Not enough % free at that time', pool.name USING ERRCODE = 'restrict_violation';
  END IF;
END $$;
CREATE FUNCTION equipment_is_enough() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r record;
BEGIN
  IF TG_TABLE_NAME = 'equipment_bookings' THEN
    PERFORM assert_equipment(b.equipment_id, b.starts_at, b.ends_at) FROM equipment_bookings b WHERE b.id = NEW.id AND b.status IN ('requested','confirmed');
  ELSE
    FOR r IN SELECT q.equipment_id, x.starts_at, x.ends_at FROM session_equipment q JOIN class_sessions x ON x.id = q.session_id
              WHERE x.id = (to_jsonb(NEW) ->> CASE WHEN TG_TABLE_NAME = 'class_sessions' THEN 'id' ELSE 'session_id' END)::uuid AND x.status = 'scheduled' ORDER BY 1 LOOP
      PERFORM assert_equipment(r.equipment_id, r.starts_at, r.ends_at);
    END LOOP;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER enough AFTER INSERT OR UPDATE OF quantity, starts_at, ends_at ON equipment_bookings DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION equipment_is_enough();
CREATE CONSTRAINT TRIGGER enough AFTER INSERT OR UPDATE ON session_equipment DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION equipment_is_enough();
CREATE CONSTRAINT TRIGGER enough_equipment AFTER UPDATE OF starts_at, ends_at ON class_sessions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION equipment_is_enough();

-- Once tagged assets belong to a pool, the pool's size is the number of them that work.
CREATE FUNCTION pool_follows_assets() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pool uuid;
BEGIN
  FOR pool IN SELECT DISTINCT p FROM unnest(ARRAY[NEW.equipment_id, CASE WHEN TG_OP = 'UPDATE' THEN OLD.equipment_id END]) p WHERE p IS NOT NULL ORDER BY p LOOP
    UPDATE equipment SET quantity = (SELECT count(*) FROM assets WHERE equipment_id = pool AND status IN ('in_store','in_use') AND condition <> 'broken') WHERE id = pool;
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER pool AFTER INSERT OR UPDATE OF equipment_id, status, condition ON assets FOR EACH ROW EXECUTE FUNCTION pool_follows_assets();

-- ---- Maintenance ----
CREATE TABLE maintenance_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_number text NOT NULL UNIQUE,
  campus_id uuid NOT NULL REFERENCES campuses(id),
  room_id uuid REFERENCES rooms(id),
  place text,
  asset_id uuid REFERENCES assets(id),
  kind text NOT NULL CHECK (kind IN ('building','electrical','plumbing','furniture','it','equipment','cleaning','security','other')),
  title text NOT NULL,
  description text NOT NULL,
  priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','urgent')),
  file_id uuid REFERENCES files(id),
  due_on date,
  status text NOT NULL DEFAULT 'reported' CHECK (status IN ('reported','accepted','done','declined','cancelled')),
  decision_note text,
  reported_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  CHECK (status <> 'declined' OR decision_note IS NOT NULL)
);
CREATE INDEX ON maintenance_requests (campus_id, status);
CREATE INDEX ON maintenance_requests (asset_id);

CREATE TABLE maintenance_schedules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL,
  instructions text,
  campus_id uuid NOT NULL REFERENCES campuses(id),
  room_id uuid REFERENCES rooms(id),
  asset_id uuid REFERENCES assets(id),
  every int NOT NULL CHECK (every > 0),
  unit text NOT NULL CHECK (unit IN ('day','week','month')),
  next_due_on date NOT NULL,
  lead_days int NOT NULL DEFAULT 7 CHECK (lead_days >= 0),
  assigned_to uuid REFERENCES users(id),
  supplier_id uuid REFERENCES suppliers(id),
  is_active boolean NOT NULL DEFAULT true,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(assigned_to, supplier_id) <= 1)
);

CREATE TABLE work_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_number text NOT NULL UNIQUE,
  request_id uuid REFERENCES maintenance_requests(id),
  schedule_id uuid REFERENCES maintenance_schedules(id),
  campus_id uuid NOT NULL REFERENCES campuses(id),
  room_id uuid REFERENCES rooms(id),
  asset_id uuid REFERENCES assets(id),
  title text NOT NULL,
  instructions text,
  assigned_to uuid REFERENCES users(id),
  supplier_id uuid REFERENCES suppliers(id),
  purchase_order_id uuid REFERENCES purchase_orders(id),
  due_on date,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','completed','verified','cancelled')),
  started_at timestamptz,
  completed_at timestamptz,
  completed_by uuid REFERENCES users(id),
  completion_note text,
  verified_by uuid REFERENCES users(id),
  verified_at timestamptz,
  close_note text,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(assigned_to, supplier_id) <= 1),
  CHECK (status NOT IN ('completed','verified') OR (completed_at IS NOT NULL AND completion_note IS NOT NULL)),
  CONSTRAINT checked_by_someone_else CHECK (verified_by <> completed_by)
);
CREATE INDEX ON work_orders (campus_id, status);
CREATE INDEX ON work_orders (assigned_to);
CREATE INDEX ON work_orders (request_id);
CREATE UNIQUE INDEX one_order_per_date ON work_orders (schedule_id, due_on) WHERE schedule_id IS NOT NULL;
CREATE TABLE work_order_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_order_id uuid NOT NULL REFERENCES work_orders(id),
  file_id uuid NOT NULL REFERENCES files(id),
  note text,
  uploaded_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON work_order_evidence (work_order_id);
-- What the work cost. Supplier money itself moves through finance bills, which a cost can point to.
CREATE TABLE work_order_costs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  work_order_id uuid NOT NULL REFERENCES work_orders(id),
  kind text NOT NULL CHECK (kind IN ('labour','materials','supplier','other')),
  description text NOT NULL,
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  payable_id uuid UNIQUE REFERENCES payables(id),
  recorded_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON work_order_costs (work_order_id);

CREATE TABLE incidents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_number text NOT NULL UNIQUE,
  campus_id uuid NOT NULL REFERENCES campuses(id),
  place text,
  occurred_at timestamptz NOT NULL,
  kind text NOT NULL CHECK (kind IN ('injury','fire','theft','security','safety','damage','other')),
  severity text NOT NULL CHECK (severity IN ('minor','serious','critical')),
  description text NOT NULL,
  people_involved text,
  immediate_action text,
  file_id uuid REFERENCES files(id),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','investigating','closed')),
  investigator_id uuid REFERENCES users(id),
  findings text,
  corrective_action text,
  maintenance_request_id uuid REFERENCES maintenance_requests(id),
  reported_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_by uuid REFERENCES users(id),
  closed_at timestamptz,
  CHECK ((status = 'closed') = (closed_at IS NOT NULL)),
  CHECK (status <> 'closed' OR (findings IS NOT NULL AND corrective_action IS NOT NULL))
);
CREATE INDEX ON incidents (campus_id, status);
CREATE TRIGGER no_delete BEFORE DELETE ON incidents FOR EACH ROW EXECUTE FUNCTION forbid_delete();

CREATE VIEW report_assets AS
  SELECT campus_id, category, status, condition, count(*) AS assets, sum(cost) AS cost FROM assets GROUP BY 1, 2, 3, 4;
CREATE VIEW report_maintenance AS
  SELECT campus_id, priority, status, count(*) AS requests, count(*) FILTER (WHERE status IN ('reported','accepted') AND due_on < current_date) AS overdue FROM maintenance_requests GROUP BY 1, 2, 3;
CREATE VIEW report_expiring AS
  SELECT 'staff_document' AS kind, s.campus_id, d.expires_on, count(*) AS items FROM staff_documents d JOIN staff_profiles s ON s.user_id = d.user_id AND s.employment_status <> 'left' WHERE d.withdrawn_at IS NULL AND d.expires_on IS NOT NULL GROUP BY 2, 3
  UNION ALL SELECT 'staff_contract', s.campus_id, c.ends_on, count(*) FROM staff_contracts c JOIN staff_profiles s ON s.user_id = c.user_id WHERE c.status = 'approved' AND c.ends_on IS NOT NULL GROUP BY 2, 3
  UNION ALL SELECT 'asset_warranty', campus_id, warranty_until, count(*) FROM assets WHERE status NOT IN ('disposed','lost') AND warranty_until IS NOT NULL GROUP BY 2, 3
  UNION ALL SELECT 'software_licence', campus_id, licence_expires_on, count(*) FROM assets WHERE status NOT IN ('disposed','lost') AND licence_expires_on IS NOT NULL GROUP BY 2, 3
  UNION ALL SELECT 'digital_resource', campus_id, expires_on, count(*) FROM digital_resources WHERE withdrawn_at IS NULL AND expires_on IS NOT NULL GROUP BY 2, 3;
`);
  await knex('roles').insert({ code: 'facilities_officer', name: 'Facilities and Procurement Officer', description: 'Assets, stores, purchasing, maintenance and equipment for a campus' });
  await grant(knex, PERMISSIONS, GRANTS);
  await knex('settings').insert(SETTINGS.map(([key, value, description]) => ({ key, value: JSON.stringify(value), description })));
};

export const down = async (knex) => {
  await ungrant(knex, PERMISSIONS);
  await knex('role_permissions').where({ role_code: 'facilities_officer' }).del();
  await knex('roles').where({ code: 'facilities_officer' }).del();
  await knex('settings').whereIn('key', SETTINGS.map(([k]) => k)).del();
  await knex.raw(`
DROP VIEW report_expiring, report_maintenance, report_assets;
DROP TABLE incidents, work_order_costs, work_order_evidence, work_orders, maintenance_schedules, maintenance_requests, equipment_booking_assets, equipment_bookings, asset_custody, asset_events, assets;
DROP TRIGGER enough ON session_equipment;
DROP TRIGGER enough_equipment ON class_sessions;
DROP FUNCTION pool_follows_assets, equipment_is_enough, assert_equipment, equipment_in_use;
`);
};
