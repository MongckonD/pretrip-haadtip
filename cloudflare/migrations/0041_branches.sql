-- 0041: สาขา (branches) — Haad Thip only (2026-12-16). Thai Namthip (D:\Pre_trip) never gets this migration.
--
-- Who sees what (enforced in the Worker, worker/branch.ts):
--   admin with users.branch_id NULL  = admin กลาง: every branch
--   admin with users.branch_id set   = admin สาขา: that branch only
--   staff (role user)                = the branch of their employee row (employees.branch_id)
-- Rows with branch_id NULL = "ยังไม่ระบุสาขา" (everything before this migration): seen by admin กลาง, and by staff
-- whose employee has no branch either — so the site works exactly as before until branches are assigned.
--
-- History stays where it happened: vehicle checks, PPE, work days and stores are stamped with the branch when they
-- are saved. A vehicle or employee that moves to another branch later does not take its history along
-- (only rows saved while it had no branch yet follow its first branch).

CREATE TABLE branches (
  id          INTEGER PRIMARY KEY,
  -- branch number: temporary B01–B19 until the real numbers arrive (change it freely: rows link by id, not by code)
  code        TEXT    NOT NULL UNIQUE
              CHECK (length(code) BETWEEN 1 AND 20 AND code = upper(trim(code)) AND code NOT GLOB '*[^A-Z0-9-]*'),
  name        TEXT    NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 60 AND name = trim(name)),
  sort_order  INTEGER NOT NULL DEFAULT 0,
  active      INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;

CREATE TRIGGER trg_branches_touch AFTER UPDATE ON branches FOR EACH ROW
WHEN NEW.updated_at IS OLD.updated_at
BEGIN
  UPDATE branches SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id;
END;

INSERT INTO branches (id, code, name, sort_order) VALUES
  ( 1, 'B01', 'หาดใหญ่',         1),
  ( 2, 'B02', 'พุนพิน',          2),
  ( 3, 'B03', 'ชุมพร',           3),
  ( 4, 'B04', 'ระนอง',           4),
  ( 5, 'B05', 'หลังสวน',         5),
  ( 6, 'B06', 'พังงา',           6),
  ( 7, 'B07', 'ตะกั่วป่า',        7),
  ( 8, 'B08', 'ภูเก็ต',           8),
  ( 9, 'B09', 'สุราษฎร์ธานี',     9),
  (10, 'B10', 'สมุย',           10),
  (11, 'B11', 'ตรัง',           11),
  (12, 'B12', 'กระบี่',          12),
  (13, 'B13', 'นครศรีธรรมราช',   13),
  (14, 'B14', 'ทุ่งสง',          14),
  (15, 'B15', 'พัทลุง',          15),
  (16, 'B16', 'สตูล',           16),
  (17, 'B17', 'ยะลา',           17),
  (18, 'B18', 'ปัตตานี',         18),
  (19, 'B19', 'นราธิวาส',        19);

-- ---------------------------------------------------------------- who belongs where
ALTER TABLE vehicles  ADD COLUMN branch_id INTEGER REFERENCES branches(id) ON DELETE RESTRICT;
ALTER TABLE employees ADD COLUMN branch_id INTEGER REFERENCES branches(id) ON DELETE RESTRICT;
-- admins only: the branch an admin manages (NULL = admin กลาง). Staff accounts keep NULL: they follow their employee.
ALTER TABLE users     ADD COLUMN branch_id INTEGER REFERENCES branches(id) ON DELETE RESTRICT;

CREATE INDEX vehicles_branch_idx  ON vehicles (branch_id);
CREATE INDEX employees_branch_idx ON employees (branch_id);

-- ---------------------------------------------------------------- history stamped with its branch
ALTER TABLE vehicle_inspections ADD COLUMN branch_id INTEGER REFERENCES branches(id) ON DELETE RESTRICT;
ALTER TABLE ppe_inspections     ADD COLUMN branch_id INTEGER REFERENCES branches(id) ON DELETE RESTRICT;
ALTER TABLE trip_activities     ADD COLUMN branch_id INTEGER REFERENCES branches(id) ON DELETE RESTRICT;
ALTER TABLE store_photos        ADD COLUMN branch_id INTEGER REFERENCES branches(id) ON DELETE RESTRICT;

-- lists of one branch for a day / range (admin สาขา, staff); admin กลาง keeps using the date indexes
CREATE INDEX vehicle_inspections_branch_day_idx ON vehicle_inspections (branch_id, inspect_date);
CREATE INDEX ppe_inspections_branch_day_idx     ON ppe_inspections (branch_id, inspect_date);
CREATE INDEX trip_activities_branch_day_idx     ON trip_activities (branch_id, activity_date);
CREATE INDEX store_photos_branch_day_idx        ON store_photos (branch_id, photo_date);

-- The Worker writes branch_id on insert. Safety net for any insert that does not: take it from the vehicle
-- (PPE: from the employee). Fires only when there is a branch to take, so it costs nothing before branches are used.
CREATE TRIGGER trg_vi_branch_stamp AFTER INSERT ON vehicle_inspections FOR EACH ROW
WHEN NEW.branch_id IS NULL AND (SELECT branch_id FROM vehicles WHERE id = NEW.vehicle_id) IS NOT NULL
BEGIN
  UPDATE vehicle_inspections SET branch_id = (SELECT branch_id FROM vehicles WHERE id = NEW.vehicle_id) WHERE id = NEW.id;
END;
CREATE TRIGGER trg_pi_branch_stamp AFTER INSERT ON ppe_inspections FOR EACH ROW
WHEN NEW.branch_id IS NULL AND (SELECT branch_id FROM employees WHERE id = NEW.employee_id) IS NOT NULL
BEGIN
  UPDATE ppe_inspections SET branch_id = (SELECT branch_id FROM employees WHERE id = NEW.employee_id) WHERE id = NEW.id;
END;
CREATE TRIGGER trg_trip_branch_stamp AFTER INSERT ON trip_activities FOR EACH ROW
WHEN NEW.branch_id IS NULL AND (SELECT branch_id FROM vehicles WHERE id = NEW.vehicle_id) IS NOT NULL
BEGIN
  UPDATE trip_activities SET branch_id = (SELECT branch_id FROM vehicles WHERE id = NEW.vehicle_id) WHERE id = NEW.id;
END;
CREATE TRIGGER trg_store_photo_branch_stamp AFTER INSERT ON store_photos FOR EACH ROW
WHEN NEW.branch_id IS NULL AND (SELECT branch_id FROM vehicles WHERE id = NEW.vehicle_id) IS NOT NULL
BEGIN
  UPDATE store_photos SET branch_id = (SELECT branch_id FROM vehicles WHERE id = NEW.vehicle_id) WHERE id = NEW.id;
END;

-- A stamped branch never changes (a move does not carry history to the new branch). Only NULL → a branch is allowed.
CREATE TRIGGER trg_vi_branch_fixed BEFORE UPDATE OF branch_id ON vehicle_inspections FOR EACH ROW
WHEN OLD.branch_id IS NOT NULL AND NEW.branch_id IS NOT OLD.branch_id
BEGIN
  SELECT RAISE(ABORT, 'BRANCH_FIXED: a saved record keeps its branch');
END;
CREATE TRIGGER trg_pi_branch_fixed BEFORE UPDATE OF branch_id ON ppe_inspections FOR EACH ROW
WHEN OLD.branch_id IS NOT NULL AND NEW.branch_id IS NOT OLD.branch_id
BEGIN
  SELECT RAISE(ABORT, 'BRANCH_FIXED: a saved record keeps its branch');
END;
CREATE TRIGGER trg_trip_branch_fixed BEFORE UPDATE OF branch_id ON trip_activities FOR EACH ROW
WHEN OLD.branch_id IS NOT NULL AND NEW.branch_id IS NOT OLD.branch_id
BEGIN
  SELECT RAISE(ABORT, 'BRANCH_FIXED: a saved record keeps its branch');
END;
CREATE TRIGGER trg_store_photo_branch_fixed BEFORE UPDATE OF branch_id ON store_photos FOR EACH ROW
WHEN OLD.branch_id IS NOT NULL AND NEW.branch_id IS NOT OLD.branch_id
BEGIN
  SELECT RAISE(ABORT, 'BRANCH_FIXED: a saved record keeps its branch');
END;

-- First branch of a vehicle / employee: its records saved while it had no branch follow it (once).
-- Later moves (branch → another branch) leave history where it was.
CREATE TRIGGER trg_vehicle_first_branch AFTER UPDATE OF branch_id ON vehicles FOR EACH ROW
WHEN OLD.branch_id IS NULL AND NEW.branch_id IS NOT NULL
BEGIN
  UPDATE vehicle_inspections SET branch_id = NEW.branch_id WHERE vehicle_id = NEW.id AND branch_id IS NULL;
  UPDATE trip_activities     SET branch_id = NEW.branch_id WHERE vehicle_id = NEW.id AND branch_id IS NULL;
  UPDATE store_photos        SET branch_id = NEW.branch_id WHERE vehicle_id = NEW.id AND branch_id IS NULL;
END;
CREATE TRIGGER trg_employee_first_branch AFTER UPDATE OF branch_id ON employees FOR EACH ROW
WHEN OLD.branch_id IS NULL AND NEW.branch_id IS NOT NULL
BEGIN
  UPDATE ppe_inspections SET branch_id = NEW.branch_id WHERE employee_id = NEW.id AND branch_id IS NULL;
END;

-- "แก้ไขล่าสุด" stays the team's last edit: stamping a branch does not move updated_at
DROP TRIGGER trg_vehicle_inspections_touch;
CREATE TRIGGER trg_vehicle_inspections_touch AFTER UPDATE ON vehicle_inspections FOR EACH ROW
WHEN NEW.updated_at IS OLD.updated_at AND NEW.branch_id IS OLD.branch_id
BEGIN
  UPDATE vehicle_inspections SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id;
END;
DROP TRIGGER trg_ppe_inspections_touch;
CREATE TRIGGER trg_ppe_inspections_touch AFTER UPDATE ON ppe_inspections FOR EACH ROW
WHEN NEW.updated_at IS OLD.updated_at AND NEW.branch_id IS OLD.branch_id
BEGIN
  UPDATE ppe_inspections SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id;
END;
DROP TRIGGER trg_trip_activities_touch;
CREATE TRIGGER trg_trip_activities_touch AFTER UPDATE ON trip_activities FOR EACH ROW
WHEN NEW.updated_at IS OLD.updated_at AND NEW.branch_id IS OLD.branch_id
BEGIN
  UPDATE trip_activities SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id;
END;

-- ---------------------------------------------------------------- one team = one branch
-- The crew of a vehicle check must be of the vehicle's branch (no lending across branches).
CREATE TRIGGER trg_vi_branch_crew_ins BEFORE INSERT ON vehicle_inspections FOR EACH ROW
WHEN EXISTS (SELECT 1 FROM employees e WHERE e.id IN (NEW.dman_id, NEW.helper1_id, NEW.helper2_id)
               AND e.branch_id IS NOT (SELECT branch_id FROM vehicles WHERE id = NEW.vehicle_id))
BEGIN
  SELECT RAISE(ABORT, 'BRANCH_MISMATCH: crew and vehicle must be of the same branch');
END;
CREATE TRIGGER trg_vi_branch_crew_upd BEFORE UPDATE OF vehicle_id, dman_id, helper1_id, helper2_id ON vehicle_inspections FOR EACH ROW
WHEN EXISTS (SELECT 1 FROM employees e WHERE e.id IN (NEW.dman_id, NEW.helper1_id, NEW.helper2_id)
               AND e.branch_id IS NOT (SELECT branch_id FROM vehicles WHERE id = NEW.vehicle_id))
BEGIN
  SELECT RAISE(ABORT, 'BRANCH_MISMATCH: crew and vehicle must be of the same branch');
END;
CREATE TRIGGER trg_pi_branch_crew_ins BEFORE INSERT ON ppe_inspections FOR EACH ROW
WHEN NEW.vehicle_id IS NOT NULL AND EXISTS (SELECT 1 FROM employees e WHERE e.id IN (NEW.employee_id, NEW.inspector_id)
               AND e.branch_id IS NOT (SELECT branch_id FROM vehicles WHERE id = NEW.vehicle_id))
BEGIN
  SELECT RAISE(ABORT, 'BRANCH_MISMATCH: crew and vehicle must be of the same branch');
END;
CREATE TRIGGER trg_pi_branch_crew_upd BEFORE UPDATE OF employee_id, inspector_id, vehicle_id ON ppe_inspections FOR EACH ROW
WHEN NEW.vehicle_id IS NOT NULL AND EXISTS (SELECT 1 FROM employees e WHERE e.id IN (NEW.employee_id, NEW.inspector_id)
               AND e.branch_id IS NOT (SELECT branch_id FROM vehicles WHERE id = NEW.vehicle_id))
BEGIN
  SELECT RAISE(ABORT, 'BRANCH_MISMATCH: crew and vehicle must be of the same branch');
END;
CREATE TRIGGER trg_trip_branch_crew_ins BEFORE INSERT ON trip_activities FOR EACH ROW
WHEN (SELECT branch_id FROM employees WHERE id = NEW.dman_id) IS NOT (SELECT branch_id FROM vehicles WHERE id = NEW.vehicle_id)
BEGIN
  SELECT RAISE(ABORT, 'BRANCH_MISMATCH: crew and vehicle must be of the same branch');
END;
CREATE TRIGGER trg_trip_branch_crew_upd BEFORE UPDATE OF vehicle_id, dman_id ON trip_activities FOR EACH ROW
WHEN (SELECT branch_id FROM employees WHERE id = NEW.dman_id) IS NOT (SELECT branch_id FROM vehicles WHERE id = NEW.vehicle_id)
BEGIN
  SELECT RAISE(ABORT, 'BRANCH_MISMATCH: crew and vehicle must be of the same branch');
END;

-- ---------------------------------------------------------------- Time activities list: + branch
DROP VIEW v_trip_activity_summary;
CREATE VIEW v_trip_activity_summary AS
SELECT
  t.id,
  t.activity_date,
  t.month,
  strftime('%H:%M', t.work_started_at, '+7 hours')                AS start_time,
  t.vehicle_id,
  v.plate,
  v.type                                                          AS vehicle_type,
  t.dman_id,
  e.name                                                          AS dman_name,
  t.vehicle_inspection_id,
  CASE WHEN t.vehicle_inspection_id IS NULL THEN 0 ELSE 1 END     AS inspected,
  coalesce((SELECT json_group_array(x.code) FROM (
              SELECT a.code FROM trip_activity_areas ta JOIN area_types a ON a.code = ta.area_code
              WHERE ta.trip_activity_id = t.id ORDER BY a.sort_order, a.code) x), '[]')   AS area_codes,
  t.work_started_at,
  t.work_ended_at,
  strftime('%H:%M', t.work_ended_at, '+7 hours')                  AS end_time,
  CASE WHEN t.work_ended_at IS NOT NULL
       THEN CAST(round((julianday(t.work_ended_at) - julianday(t.work_started_at)) * 1440) AS INTEGER) END AS work_minutes,
  CASE WHEN t.work_ended_at IS NULL THEN 'กำลังทำงาน' ELSE 'จบงานแล้ว' END AS work_status,
  t.created_by,
  t.updated_by,
  t.created_at,
  t.updated_at,
  t.branch_id
FROM trip_activities t
JOIN vehicles v  ON v.id = t.vehicle_id
JOIN employees e ON e.id = t.dman_id;
