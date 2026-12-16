-- Local test data for npm run test:delivery (LOCAL D1 only — never run with --remote).
--   npm run db:seed:local
-- Safe to run again (INSERT OR IGNORE). Accounts have no usable password: the tests sign in with sessions they make.
INSERT OR IGNORE INTO employees (id, name, role, active) VALUES
  ('EMP01', 'สมชาย ใจดี', 'D-Man', 1),
  ('EMP02', 'วิชัย', 'Helper', 1),
  ('EMP03', 'ประสิทธิ์', 'Helper', 1),
  ('EMP04', '', NULL, 1),
  ('EMP05', '', NULL, 1),
  ('EMP06', '', NULL, 1);
INSERT OR IGNORE INTO users (id, display_name, role, employee_id, active, password_hash) VALUES
  ('super1', 'SUPER1', 'admin', NULL, 1, 'pbkdf2-sha256$1$x$x'),
  ('staff1', 'STAFF1', 'user', 'EMP01', 1, 'pbkdf2-sha256$1$x$x'),
  ('staff2', 'STAFF2', 'user', NULL, 1, 'pbkdf2-sha256$1$x$x');
INSERT OR IGNORE INTO user_consents (user_id, version) VALUES ('staff1', '2026-11-17'), ('staff2', '2026-11-17');
INSERT OR IGNORE INTO driver_licenses (user_id, full_name, license_no, expiry_date, lifetime)
  SELECT 'staff1', 'สมชาย ใจดี', '65012345', NULL, 1 WHERE NOT EXISTS (SELECT 1 FROM driver_licenses WHERE user_id = 'staff1');
INSERT OR IGNORE INTO vehicles (id, plate, type, active) VALUES
  ('local-veh-701234', '70 1234', '6 ล้อ', 1),
  ('local-veh-805678', '80-5678', '4 ล้อ ตู้ทึบ', 1);
