-- Helper 3: a vehicle check may carry a third helper (D-Man + up to 3 helpers).
-- Same rules as Helper 2: a different person from the rest of the crew, only after Helper 1 and 2,
-- same branch as the vehicle, locked once the check is approved.

ALTER TABLE vehicle_inspections ADD COLUMN helper3_id TEXT REFERENCES employees(id) ON DELETE RESTRICT
  CHECK (helper3_id IS NULL OR (helper2_id IS NOT NULL
         AND helper3_id <> dman_id AND helper3_id <> helper1_id AND helper3_id <> helper2_id));

CREATE INDEX vehicle_inspections_helper3_idx ON vehicle_inspections (helper3_id);

DROP TRIGGER trg_vi_lock_update;
CREATE TRIGGER trg_vi_lock_update BEFORE UPDATE ON vehicle_inspections FOR EACH ROW
WHEN OLD.approved_at IS NOT NULL AND NEW.approved_at IS NOT NULL AND (
     NEW.inspect_date    IS NOT OLD.inspect_date
  OR NEW.inspect_time    IS NOT OLD.inspect_time
  OR NEW.vehicle_id      IS NOT OLD.vehicle_id
  OR NEW.mileage         IS NOT OLD.mileage
  OR NEW.dman_id         IS NOT OLD.dman_id
  OR NEW.helper1_id      IS NOT OLD.helper1_id
  OR NEW.helper2_id      IS NOT OLD.helper2_id
  OR NEW.helper3_id      IS NOT OLD.helper3_id
  OR NEW.declared_result IS NOT OLD.declared_result
  OR NEW.note            IS NOT OLD.note
  OR NEW.source          IS NOT OLD.source)
BEGIN
  SELECT RAISE(ABORT, 'LOCKED: vehicle inspection is approved');
END;

DROP TRIGGER trg_vi_branch_crew_ins;
CREATE TRIGGER trg_vi_branch_crew_ins BEFORE INSERT ON vehicle_inspections FOR EACH ROW
WHEN EXISTS (SELECT 1 FROM employees e WHERE e.id IN (NEW.dman_id, NEW.helper1_id, NEW.helper2_id, NEW.helper3_id)
               AND e.branch_id IS NOT (SELECT branch_id FROM vehicles WHERE id = NEW.vehicle_id))
BEGIN
  SELECT RAISE(ABORT, 'BRANCH_MISMATCH: crew and vehicle must be of the same branch');
END;

DROP TRIGGER trg_vi_branch_crew_upd;
CREATE TRIGGER trg_vi_branch_crew_upd BEFORE UPDATE OF vehicle_id, dman_id, helper1_id, helper2_id, helper3_id ON vehicle_inspections FOR EACH ROW
WHEN EXISTS (SELECT 1 FROM employees e WHERE e.id IN (NEW.dman_id, NEW.helper1_id, NEW.helper2_id, NEW.helper3_id)
               AND e.branch_id IS NOT (SELECT branch_id FROM vehicles WHERE id = NEW.vehicle_id))
BEGIN
  SELECT RAISE(ABORT, 'BRANCH_MISMATCH: crew and vehicle must be of the same branch');
END;
