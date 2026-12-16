-- 0040: remove parts nothing uses any more (2026-12-14)
--   1. the old delivery plan + store timer (ร้านค้าที่ต้องส่ง / จับเวลาร้านค้า, migrations 0022–0027):
--      switched off since 2026-11-26, replaced by บันทึกเวลาร้านค้า (store_photos). Its data goes with it.
--   2. the report views for /api/reports (Excel / Power BI links, migration 0002 and later): no page or link used them.
--      result_codes and non_working_days were read only by those views.
--   3. vehicle_inspections.line_photo_sent (old Excel column H "ส่งภาพ LINE"): never filled in by the app.
-- Kept: v_trip_activity_summary (Time activities list), store_photos and everything of บันทึกเวลาร้านค้า.

-- 1. old delivery plan + store timer (children first: foreign keys)
DROP TRIGGER IF EXISTS trg_trip_end_store_open;
DROP TRIGGER IF EXISTS trg_store_visit_ins;
DROP TRIGGER IF EXISTS trg_store_visit_upd;
DROP VIEW IF EXISTS v_store_visit_summary;
DROP TABLE IF EXISTS store_visits;
DROP TABLE IF EXISTS delivery_bills;
DROP TABLE IF EXISTS delivery_plan;
DROP TABLE IF EXISTS stores;

-- 2. report views (views built on other views first), then the tables only they read
DROP VIEW IF EXISTS v_daily_summary;
DROP VIEW IF EXISTS v_employee_monthly_summary;
DROP VIEW IF EXISTS v_employee_daily_activity;
DROP VIEW IF EXISTS v_daily_vehicle_status;
DROP VIEW IF EXISTS v_daily_ppe_status;
DROP VIEW IF EXISTS v_vehicle_item_results;
DROP VIEW IF EXISTS v_ppe_item_results;
DROP VIEW IF EXISTS v_mileage_check;
DROP VIEW IF EXISTS v_vehicle_day_summary;
DROP VIEW IF EXISTS v_vehicle_inspection_summary;
DROP VIEW IF EXISTS v_ppe_inspection_summary;
DROP TABLE IF EXISTS result_codes;
DROP TABLE IF EXISTS non_working_days;

-- 3. line_photo_sent: the approval lock trigger names it, so it is dropped first and made again without it
DROP TRIGGER IF EXISTS trg_vi_lock_update;
ALTER TABLE vehicle_inspections DROP COLUMN line_photo_sent;
CREATE TRIGGER trg_vi_lock_update BEFORE UPDATE ON vehicle_inspections FOR EACH ROW
WHEN OLD.approved_at IS NOT NULL AND NEW.approved_at IS NOT NULL AND (
     NEW.inspect_date    IS NOT OLD.inspect_date
  OR NEW.inspect_time    IS NOT OLD.inspect_time
  OR NEW.vehicle_id      IS NOT OLD.vehicle_id
  OR NEW.mileage         IS NOT OLD.mileage
  OR NEW.dman_id         IS NOT OLD.dman_id
  OR NEW.helper1_id      IS NOT OLD.helper1_id
  OR NEW.helper2_id      IS NOT OLD.helper2_id
  OR NEW.declared_result IS NOT OLD.declared_result
  OR NEW.note            IS NOT OLD.note
  OR NEW.source          IS NOT OLD.source)
BEGIN
  SELECT RAISE(ABORT, 'LOCKED: vehicle inspection is approved');
END;
