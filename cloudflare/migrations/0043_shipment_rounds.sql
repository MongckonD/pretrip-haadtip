-- Shipment rounds: a vehicle may deliver more than one round a day. Each round has its own shipment number
-- (digits, unique), its own work clock (trip_activities), stores, ถึงสาขา, ส่งมอบเงิน and เลขไมล์กลับ.
--   * round 1's shipment number is entered with the morning vehicle check (required)
--   * round 2, 3 … start from the vehicle check page once the previous round has ended ("จบงาน")
-- trip_activities was 1 row per vehicle-day (UNIQUE (activity_date, vehicle_id)): rebuilt as 1 row per round.
-- Every existing row is kept (it becomes round 1 without a shipment number).

-- 1. the rounds --------------------------------------------------------------------------------------------------
CREATE TABLE shipments (
  id                     TEXT    PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  ship_date              TEXT    NOT NULL CHECK (date(ship_date) IS ship_date),
  vehicle_id             TEXT    NOT NULL REFERENCES vehicles(id) ON DELETE RESTRICT,
  vehicle_inspection_id  TEXT    NOT NULL REFERENCES vehicle_inspections(id) ON DELETE CASCADE,
  round_no               INTEGER NOT NULL CHECK (round_no BETWEEN 1 AND 9),
  shipment_no            TEXT    NOT NULL UNIQUE
                                 CHECK (length(shipment_no) BETWEEN 1 AND 20 AND shipment_no NOT GLOB '*[^0-9]*'),
  created_by             TEXT    REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL,
  updated_by             TEXT    REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL,
  created_at             TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at             TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  branch_id              INTEGER REFERENCES branches(id) ON DELETE RESTRICT,
  CONSTRAINT shipments_round_uq UNIQUE (vehicle_inspection_id, round_no)
) STRICT;
CREATE INDEX shipments_day_vehicle_idx ON shipments (ship_date, vehicle_id, round_no);
CREATE INDEX shipments_branch_day_idx  ON shipments (branch_id, ship_date);

-- a round belongs to its vehicle check's day and vehicle; round N needs round N-1 first
CREATE TRIGGER trg_shipment_check_match BEFORE INSERT ON shipments FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM vehicle_inspections v
                  WHERE v.id = NEW.vehicle_inspection_id AND v.inspect_date = NEW.ship_date AND v.vehicle_id = NEW.vehicle_id)
  OR (NEW.round_no > 1 AND NOT EXISTS (SELECT 1 FROM shipments s
                                        WHERE s.vehicle_inspection_id = NEW.vehicle_inspection_id AND s.round_no = NEW.round_no - 1))
BEGIN
  SELECT RAISE(ABORT, 'SHIPMENT_ROUND: a round needs its own day''s vehicle check and the round before it');
END;

-- 2. set aside what depends on trip_activities (children rows, the view, triggers of other tables) --------------
CREATE TABLE trip_activity_areas_keep   AS SELECT * FROM trip_activity_areas;
CREATE TABLE trip_branch_arrivals_keep  AS SELECT * FROM trip_branch_arrivals;
CREATE TABLE trip_money_handovers_keep  AS SELECT * FROM trip_money_handovers;
CREATE TABLE trip_return_mileages_keep  AS SELECT * FROM trip_return_mileages;
DROP TABLE trip_activity_areas;
DROP TABLE trip_branch_arrivals;
DROP TABLE trip_money_handovers;
DROP TABLE trip_return_mileages;
DROP VIEW v_trip_activity_summary;
DROP TRIGGER trg_vi_trip_match_upd;
DROP TRIGGER trg_vehicle_first_branch;

-- 3. trip_activities: 1 row per round ---------------------------------------------------------------------------
CREATE TABLE trip_activities_new (
  id                     TEXT    PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  activity_date          TEXT    NOT NULL CHECK (date(activity_date) IS activity_date),
  month                  TEXT    GENERATED ALWAYS AS (substr(activity_date, 1, 7)) VIRTUAL,
  vehicle_id             TEXT    NOT NULL REFERENCES vehicles(id) ON DELETE RESTRICT,
  dman_id                TEXT    NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
  vehicle_inspection_id  TEXT    REFERENCES vehicle_inspections(id) ON DELETE SET NULL,
  created_by             TEXT    REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL,
  updated_by             TEXT    REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL,
  created_at             TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at             TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  work_started_at        TEXT,
  work_started_by        TEXT    REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL,
  work_ended_at          TEXT,
  work_ended_by          TEXT    REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL,
  branch_id              INTEGER REFERENCES branches(id) ON DELETE RESTRICT,
  round_no               INTEGER NOT NULL DEFAULT 1 CHECK (round_no BETWEEN 1 AND 9),
  shipment_id            TEXT    UNIQUE REFERENCES shipments(id) ON DELETE SET NULL,
  CONSTRAINT trip_activities_day_vehicle_round_uq UNIQUE (activity_date, vehicle_id, round_no)
) STRICT;
INSERT INTO trip_activities_new (id, activity_date, vehicle_id, dman_id, vehicle_inspection_id, created_by, updated_by,
                                 created_at, updated_at, work_started_at, work_started_by, work_ended_at, work_ended_by, branch_id, round_no)
  SELECT id, activity_date, vehicle_id, dman_id, vehicle_inspection_id, created_by, updated_by,
         created_at, updated_at, work_started_at, work_started_by, work_ended_at, work_ended_by, branch_id, 1
    FROM trip_activities;
DROP TABLE trip_activities;
ALTER TABLE trip_activities_new RENAME TO trip_activities;

CREATE INDEX trip_activities_vehicle_idx    ON trip_activities (vehicle_id, activity_date);
CREATE INDEX trip_activities_dman_idx       ON trip_activities (dman_id, activity_date);
CREATE INDEX trip_activities_vi_idx         ON trip_activities (vehicle_inspection_id);
CREATE INDEX trip_activities_branch_day_idx ON trip_activities (branch_id, activity_date);

CREATE TRIGGER trg_trip_vi_match_ins BEFORE INSERT ON trip_activities FOR EACH ROW
WHEN NEW.vehicle_inspection_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM vehicle_inspections v
  WHERE v.id = NEW.vehicle_inspection_id AND v.inspect_date = NEW.activity_date AND v.vehicle_id = NEW.vehicle_id)
BEGIN
  SELECT RAISE(ABORT, 'TRIP_VEHICLE_MISMATCH: vehicle_inspection_id must have the same date and vehicle');
END;
CREATE TRIGGER trg_trip_vi_match_upd BEFORE UPDATE OF vehicle_inspection_id, activity_date, vehicle_id ON trip_activities FOR EACH ROW
WHEN NEW.vehicle_inspection_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM vehicle_inspections v
  WHERE v.id = NEW.vehicle_inspection_id AND v.inspect_date = NEW.activity_date AND v.vehicle_id = NEW.vehicle_id)
BEGIN
  SELECT RAISE(ABORT, 'TRIP_VEHICLE_MISMATCH: vehicle_inspection_id must have the same date and vehicle');
END;
-- a round's work record carries that round's shipment (same day, vehicle and round number)
CREATE TRIGGER trg_trip_shipment_match BEFORE INSERT ON trip_activities FOR EACH ROW
WHEN NEW.shipment_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM shipments s
  WHERE s.id = NEW.shipment_id AND s.ship_date = NEW.activity_date AND s.vehicle_id = NEW.vehicle_id AND s.round_no = NEW.round_no)
BEGIN
  SELECT RAISE(ABORT, 'SHIPMENT_ROUND: the work record must match its shipment (day, vehicle, round)');
END;
CREATE TRIGGER trg_trip_work_ins BEFORE INSERT ON trip_activities FOR EACH ROW
WHEN (NEW.work_ended_at IS NOT NULL AND (NEW.work_started_at IS NULL OR NEW.work_ended_at < NEW.work_started_at))
BEGIN
  SELECT RAISE(ABORT, 'WORK_TIME: work_ended_at needs work_started_at and must not be earlier');
END;
CREATE TRIGGER trg_trip_work_upd BEFORE UPDATE OF work_started_at, work_ended_at ON trip_activities FOR EACH ROW
WHEN (NEW.work_ended_at IS NOT NULL AND (NEW.work_started_at IS NULL OR NEW.work_ended_at < NEW.work_started_at))
BEGIN
  SELECT RAISE(ABORT, 'WORK_TIME: work_ended_at needs work_started_at and must not be earlier');
END;
CREATE TRIGGER trg_trip_start_required BEFORE INSERT ON trip_activities FOR EACH ROW
WHEN NEW.work_started_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'WORK_TIME: work_started_at is required');
END;
CREATE TRIGGER trg_trip_start_keep BEFORE UPDATE OF work_started_at ON trip_activities FOR EACH ROW
WHEN NEW.work_started_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'WORK_TIME: work_started_at is required');
END;
CREATE TRIGGER trg_trip_branch_stamp AFTER INSERT ON trip_activities FOR EACH ROW
WHEN NEW.branch_id IS NULL AND (SELECT branch_id FROM vehicles WHERE id = NEW.vehicle_id) IS NOT NULL
BEGIN
  UPDATE trip_activities SET branch_id = (SELECT branch_id FROM vehicles WHERE id = NEW.vehicle_id) WHERE id = NEW.id;
END;
CREATE TRIGGER trg_trip_branch_fixed BEFORE UPDATE OF branch_id ON trip_activities FOR EACH ROW
WHEN OLD.branch_id IS NOT NULL AND NEW.branch_id IS NOT OLD.branch_id
BEGIN
  SELECT RAISE(ABORT, 'BRANCH_FIXED: a saved record keeps its branch');
END;
CREATE TRIGGER trg_trip_activities_touch AFTER UPDATE ON trip_activities FOR EACH ROW
WHEN NEW.updated_at IS OLD.updated_at AND NEW.branch_id IS OLD.branch_id
BEGIN
  UPDATE trip_activities SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id;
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

-- 4. the children back (same definitions), with their rows ----------------------------------------------------
CREATE TABLE trip_activity_areas (
  trip_activity_id  TEXT NOT NULL REFERENCES trip_activities(id) ON DELETE CASCADE,
  area_code         TEXT NOT NULL REFERENCES area_types(code) ON UPDATE CASCADE ON DELETE RESTRICT,
  PRIMARY KEY (trip_activity_id, area_code)
) STRICT, WITHOUT ROWID;
CREATE TABLE trip_branch_arrivals (
  trip_activity_id  TEXT    PRIMARY KEY REFERENCES trip_activities(id) ON DELETE CASCADE,
  arrived_at        TEXT    NOT NULL,
  arrived_by        TEXT    REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL,
  created_at        TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT, WITHOUT ROWID;
CREATE TABLE trip_money_handovers (
  trip_activity_id  TEXT    PRIMARY KEY REFERENCES trip_activities(id) ON DELETE CASCADE,
  handed_at         TEXT    NOT NULL,
  handed_by         TEXT    REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL,
  created_at        TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT, WITHOUT ROWID;
CREATE TABLE trip_return_mileages (
  trip_activity_id  TEXT    PRIMARY KEY REFERENCES trip_activities(id) ON DELETE CASCADE,
  mileage           INTEGER NOT NULL CHECK (mileage BETWEEN 0 AND 9999999),
  r2_key            TEXT    NOT NULL UNIQUE CHECK (length(r2_key) BETWEEN 10 AND 200),
  recorded_at       TEXT    NOT NULL,
  recorded_by       TEXT    REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL,
  created_at        TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT, WITHOUT ROWID;
INSERT INTO trip_activity_areas  SELECT * FROM trip_activity_areas_keep;
INSERT INTO trip_branch_arrivals SELECT * FROM trip_branch_arrivals_keep;
INSERT INTO trip_money_handovers SELECT * FROM trip_money_handovers_keep;
INSERT INTO trip_return_mileages SELECT * FROM trip_return_mileages_keep;
DROP TABLE trip_activity_areas_keep;
DROP TABLE trip_branch_arrivals_keep;
DROP TABLE trip_money_handovers_keep;
DROP TABLE trip_return_mileages_keep;

-- 5. stores belong to a round ------------------------------------------------------------------------------------
ALTER TABLE store_photos ADD COLUMN trip_activity_id TEXT REFERENCES trip_activities(id) ON DELETE SET NULL;
UPDATE store_photos SET trip_activity_id = (SELECT t.id FROM trip_activities t
                                             WHERE t.activity_date = store_photos.photo_date AND t.vehicle_id = store_photos.vehicle_id)
 WHERE trip_activity_id IS NULL;
CREATE INDEX store_photos_trip_idx ON store_photos (trip_activity_id, taken_at);

-- 6. the view (now with round and shipment) and the triggers set aside in step 2 ---------------------------------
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
  t.branch_id,
  t.round_no,
  s.shipment_no
FROM trip_activities t
JOIN vehicles v  ON v.id = t.vehicle_id
JOIN employees e ON e.id = t.dman_id
LEFT JOIN shipments s ON s.id = t.shipment_id;

CREATE TRIGGER trg_vi_trip_match_upd BEFORE UPDATE OF inspect_date, vehicle_id ON vehicle_inspections FOR EACH ROW
WHEN EXISTS (
  SELECT 1 FROM trip_activities t
  WHERE t.vehicle_inspection_id = NEW.id
    AND (t.activity_date <> NEW.inspect_date OR t.vehicle_id <> NEW.vehicle_id))
BEGIN
  SELECT RAISE(ABORT, 'TRIP_VEHICLE_MISMATCH: linked trip activities have a different date or vehicle');
END;
CREATE TRIGGER trg_vehicle_first_branch AFTER UPDATE OF branch_id ON vehicles FOR EACH ROW
WHEN OLD.branch_id IS NULL AND NEW.branch_id IS NOT NULL
BEGIN
  UPDATE vehicle_inspections SET branch_id = NEW.branch_id WHERE vehicle_id = NEW.id AND branch_id IS NULL;
  UPDATE trip_activities     SET branch_id = NEW.branch_id WHERE vehicle_id = NEW.id AND branch_id IS NULL;
  UPDATE store_photos        SET branch_id = NEW.branch_id WHERE vehicle_id = NEW.id AND branch_id IS NULL;
  UPDATE shipments           SET branch_id = NEW.branch_id WHERE vehicle_id = NEW.id AND branch_id IS NULL;
END;
