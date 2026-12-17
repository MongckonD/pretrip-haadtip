/**
 * Vehicle check rules + photo names + store log (บันทึกเวลาร้านค้า) + work-day stamps + first passwords + vehicle delete rules — end-to-end tests against the LOCAL Worker and LOCAL D1.
 * Never touches the live database.
 *
 *   npm run test:delivery
 *
 * What it does, in one go:
 *   1. checks port 8787 is free, applies local migrations, starts `wrangler dev --port 8787` (feature switch on via .dev.vars)
 *   2. creates its own test data: 2 sessions (admin super1, staff staff1), a vehicle check of another team, test vehicles
 *   3. runs the checks below and prints PASS / FAIL
 *   4. removes everything it created (test vehicles / employees start with ZT-, sessions marked "zt-test") and stops the Worker
 *
 * Needs the local seed accounts: super1 (admin) and staff1 (user, employee EMP01, consent + licence on file),
 * staff2, employee EMP03, and active vehicles "70 1234" and "80-5678".
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 8787;
const BASE = `http://127.0.0.1:${PORT}`;
/** SWITCHES_OFF=1 → the Worker runs like the live site: PPE team photo, ถึงสาขา and เลขไมล์กลับ switched off */
const SWITCHES_OFF = process.env.SWITCHES_OFF === '1';
/** วางกรวย + หนุนล้อ photos before the store timer (FEATURE_STORE_SAFETY, migration 0038) */
const SAFETY_ON = !SWITCHES_OFF;
/** โหมดพนักงาน: an admin linked to an employee works on the staff page as staff (FEATURE_STAFF_MODE) */
const STAFF_MODE_ON = !SWITCHES_OFF;

// the local Worker drops idle keep-alive sockets while a slow `wrangler d1 execute` runs between requests;
// fetch then fails at once with ECONNRESET before the request reaches the Worker, so send it again once
const rawFetch = globalThis.fetch;
globalThis.fetch = async (...args) => {
  try { return await rawFetch(...args); }
  catch (e) {
    if (e?.cause?.code !== 'ECONNRESET') throw e;
    return rawFetch(...args);
  }
};
const DB = 'pretrip-ppe-haadtip';
const UA = 'zt-test'; // marks the test sessions
const win = process.platform === 'win32';

/* ------------------------------------------------------------ helpers ------------------------------------------------------------ */

const day = (n) => new Date(Date.now() + 7 * 3600_000 + n * 86_400_000).toISOString().slice(0, 10); // Thai date
const TODAY = day(0), PAST = day(-3);

function wrangler(args) {
  return execFileSync(win ? 'npx.cmd' : 'npx', ['wrangler', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: win });
}
/**
 * Run SQL on the LOCAL database and return the rows of the last statement. The SQL goes through a temp file
 * (--file): on Windows the shell would split a --command argument on its spaces.
 */
function sql(command) {
  const file = join(tmpdir(), `zt-${process.pid}-${randomBytes(4).toString('hex')}.sql`);
  writeFileSync(file, command);
  try {
    const out = wrangler(['d1', 'execute', DB, '--local', '--json', '--file', file]);
    const res = JSON.parse(out.slice(out.indexOf('[')));
    return res[res.length - 1]?.results ?? [];
  } catch (e) {
    // keep wrangler's own message (the SQL error) in the error, not only "Command failed"
    const detail = `${e.stdout ?? ''} ${e.stderr ?? ''}`.replace(/\s+/g, ' ').trim().slice(0, 600);
    throw new Error(`${String(e.message).split('\n')[0]} — ${detail}`);
  } finally {
    rmSync(file, { force: true });
  }
}
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

function portInUse(port) {
  return new Promise((resolve) => {
    const c = createConnection({ port, host: '127.0.0.1' }, () => { c.destroy(); resolve(true); });
    c.on('error', () => resolve(false));
  });
}

let worker = null;
function startWorker() {
  return new Promise((resolve, reject) => {
    worker = spawn(win ? 'npx.cmd' : 'npx', ['wrangler', 'dev', '--port', String(PORT), '--local-upstream', `127.0.0.1:${PORT}`, '--upstream-protocol', 'http',
      ...(SWITCHES_OFF ? ['--var', 'FEATURE_PPE_PHOTO:0', '--var', 'FEATURE_BRANCH_ARRIVAL:0', '--var', 'FEATURE_RETURN_MILEAGE:0', '--var', 'FEATURE_PPE_FIRST:0', '--var', 'FEATURE_STORE_SAFETY:0', '--var', 'FEATURE_STAFF_MODE:0'] : [])], { shell: win, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => reject(new Error('wrangler dev did not start within 90 s')), 90_000);
    // WORKER_LOG=<file>: keep the local Worker's output (for a crash during the tests)
    const log = process.env.WORKER_LOG;
    const onData = (d) => {
      if (log) appendFileSync(log, String(d));
      if (String(d).includes('Ready on')) { clearTimeout(timer); resolve(); }
    };
    worker.stdout.on('data', onData);
    worker.stderr.on('data', onData);
    worker.on('exit', (code) => { clearTimeout(timer); reject(new Error(`wrangler dev exited (${code})`)); });
  });
}
function stopWorker() {
  if (!worker || worker.exitCode !== null) return;
  worker.removeAllListeners('exit');
  if (win) { try { execFileSync('taskkill', ['/pid', String(worker.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* already gone */ } }
  else worker.kill('SIGTERM');
}

function newSession(userId) {
  const token = randomBytes(24).toString('hex');
  const hash = createHash('sha256').update(token).digest('hex');
  sql(`INSERT INTO sessions (token_hash, user_id, expires_at, user_agent)
       VALUES (${q(hash)}, ${q(userId)}, strftime('%Y-%m-%dT%H:%M:%fZ','now','+2 hours'), ${q(UA)})`);
  return token;
}
/** a fresh เลข Shipment (digits, never used before) for every vehicle check the tests send (migration 0043) */
let shipSeq = 0;
const newShipment = () => `9${Date.now()}${String(++shipSeq).padStart(3, '0')}`;
function api(token) {
  return async (method, path, body) => {
    if (method === 'POST' && path === '/api/vehicle-inspections' && body && body.shipment === undefined) body = { ...body, shipment: newShipment() };
    const r = await fetch(BASE + path, {
      method,
      headers: { cookie: `__Host-pt_session=${token}`, 'content-type': 'application/json', origin: BASE, 'x-requested-with': 'pretrip' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { st: r.status, j: await r.json().catch(() => null) };
  };
}

let passed = 0, failed = 0;
function check(label, ok, detail) {
  if (ok) passed++; else failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `\n      ${JSON.stringify(detail).slice(0, 400)}`}`);
}
const section = (t) => console.log(`\n— ${t}`);

/* ------------------------------------------------------------ test data ------------------------------------------------------------ */

const created = { checks: [], storePhotos: [], trips: [] };

function prerequisites() {
  const need = sql(`SELECT
      (SELECT count(*) FROM users WHERE id = 'super1' AND role = 'admin' AND active = 1) AS admin,
      (SELECT count(*) FROM users WHERE id = 'staff1' AND role = 'user' AND active = 1 AND employee_id = 'EMP01') AS staff,
      (SELECT count(*) FROM users WHERE id = 'staff2') AS staff2,
      (SELECT count(*) FROM employees WHERE id = 'EMP03') AS emp3,
      (SELECT count(*) FROM vehicles WHERE plate IN ('70 1234', '80-5678') AND active = 1) AS veh`)[0];
  const missing = [];
  if (!need.admin) missing.push('admin super1');
  if (!need.staff) missing.push('staff1 (EMP01)');
  if (!need.staff2) missing.push('staff2');
  if (!need.emp3) missing.push('employee EMP03');
  if (need.veh !== 2) missing.push('vehicles 70 1234 / 80-5678');
  if (missing.length) throw new Error(`local database is missing: ${missing.join(', ')}`);
}

function cleanup() {
  const ids = created.checks.map(q).join(',');
  // PPE saved by the team-photo tests (only when there was none before): rows, team photo row and its files
  if (created.ppe) {
    const keys = sql(`SELECT r2_key FROM ppe_team_photos WHERE inspect_date = ${q(TODAY)}`).map((x) => x.r2_key).concat(created.photos ?? []);
    sql(`DELETE FROM ppe_inspection_results WHERE ppe_inspection_id IN (SELECT id FROM ppe_inspections WHERE inspect_date = ${q(TODAY)} AND employee_id = 'EMP01');
         DELETE FROM ppe_inspections WHERE inspect_date = ${q(TODAY)} AND employee_id = 'EMP01';
         DELETE FROM ppe_team_photos WHERE inspect_date = ${q(TODAY)};`);
    for (const k of keys.filter(Boolean)) { try { wrangler(['r2', 'object', 'delete', `pretrip-inspection-photos-haadtip/${k}`, '--local']); } catch { /* already gone */ } }
    created.ppe = false; created.photos = [];
  }
  // dashboard photos uploaded by the return-mileage tests (their rows go with the ZT- work records below)
  for (const k of created.odo ?? []) { try { wrangler(['r2', 'object', 'delete', `pretrip-inspection-photos-haadtip/${k}`, '--local']); } catch { /* already gone */ } }
  created.odo = [];
  // store photos made by the tests: the rows, then their files in the LOCAL R2
  // work records started by the store-photo tests (on a real test vehicle, not ZT-)
  if (created.trips.length) { sql(`DELETE FROM trip_activities WHERE id IN (${created.trips.map(q).join(',')})`); created.trips = []; }
  const sp = created.storePhotos.map(q).join(',');
  if (sp) {
    const keys = sql(`SELECT r2_key FROM store_photos WHERE id IN (${sp}) AND r2_key IS NOT NULL UNION ALL SELECT r2_key FROM store_equipment_photos WHERE store_photo_id IN (${sp})
                      UNION ALL SELECT r2_key FROM store_safety_photos WHERE store_photo_id IN (${sp})`).map((x) => x.r2_key);
    sql(`DELETE FROM store_photos WHERE id IN (${sp})`);
    for (const k of keys) { try { wrangler(['r2', 'object', 'delete', `pretrip-inspection-photos-haadtip/${k}`, '--local']); } catch { /* already gone */ } }
    created.storePhotos = [];
  }
  // the test vehicles' work records, then the test rows themselves
  sql(`DELETE FROM trip_activities WHERE vehicle_id IN (SELECT id FROM vehicles WHERE plate LIKE 'ZT-%');
       DELETE FROM ppe_inspections WHERE employee_id LIKE 'ZT-%';
       DELETE FROM store_photos WHERE vehicle_id IN (SELECT id FROM vehicles WHERE plate LIKE 'ZT-%');
       DELETE FROM shipments WHERE vehicle_id IN (SELECT id FROM vehicles WHERE plate LIKE 'ZT-%');
       ${ids ? `DELETE FROM vehicle_inspections WHERE id IN (${ids});` : ''}
       -- the fixed test ids, from any day (a run left on another day would block today's insert)
       DELETE FROM vehicle_inspections WHERE id = 'zt-other-team';
       DELETE FROM vehicle_inspections WHERE vehicle_id IN (SELECT id FROM vehicles WHERE plate LIKE 'ZT-%');
       DELETE FROM vehicles WHERE plate LIKE 'ZT-%';
       DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE employee_id LIKE 'ZT-%');
       DELETE FROM user_consents WHERE user_id IN (SELECT id FROM users WHERE employee_id LIKE 'ZT-%');
       DELETE FROM sessions WHERE user_id = 'zt-admin1';
       DELETE FROM user_consents WHERE user_id = 'zt-admin1';
       DELETE FROM users WHERE id = 'zt-admin1';
       DELETE FROM users WHERE employee_id LIKE 'ZT-%';
       DELETE FROM employees WHERE id LIKE 'ZT-%';
       DELETE FROM employees WHERE emp_code LIKE 'ZTIMP%';
       DELETE FROM branches WHERE code LIKE 'ZT%';
       DELETE FROM sessions WHERE user_agent = ${q(UA)};`);
}

/* -------------------------------------------------------------- tests -------------------------------------------------------------- */

/** เลขไมล์กลับ (switch on): "จบงาน" needs one — older tests write it straight to the database first */
const giveMileage = (tripId) => {
  if (!SWITCHES_OFF) sql(`INSERT OR IGNORE INTO trip_return_mileages (trip_activity_id, mileage, r2_key, recorded_at) VALUES (${q(tripId)}, 9999999, ${q('zt-odometer-' + tripId)}, ${q(new Date().toISOString())})`);
};

/** every active check item = ผ่าน (a vehicle check must answer them all) */
let ACTIVE_ITEMS = [];
const allPass = () => Object.fromEntries(ACTIVE_ITEMS.map((n) => [n, 1]));
const dbErr = (command) => { try { sql(command); return 'ok'; } catch (e) { return `${e.message} ${e.stdout ?? ''} ${e.stderr ?? ''}`; } };

async function vehicleCheckTests(staff) {
  section('vehicle check rules (mileage, every item, one vehicle a day)');
  sql(`INSERT INTO vehicles (id, plate, type, active) VALUES ('zt-veh-c1', 'ZT-C1', 'ทดสอบ', 1), ('zt-veh-c2', 'ZT-C2', 'ทดสอบ', 1);`);
  // staff1 is EMP01: as D-Man of the form, so the team rule lets the save through
  const body = (plate, extra = {}) => ({ date: TODAY, time: '08:00', dman: 'EMP01', h1: '', h2: '', plate, mileage: '5000', note: '', results: allPass(), photos: {}, defects: {}, ...extra });
  let r = await staff('POST', '/api/vehicle-inspections', body('ZT-C1', { mileage: '' }));
  check('no mileage = cannot send', r.st === 400 && /เลขไมล์/.test(r.j?.error), r);
  const some = Object.fromEntries(ACTIVE_ITEMS.slice(0, 3).map((n) => [n, 1]));
  r = await staff('POST', '/api/vehicle-inspections', body('ZT-C1', { results: some }));
  check('not every item checked = cannot send (names the missing items)', r.st === 400 && /ยังไม่ได้ตรวจ \d+ ข้อ/.test(r.j?.error), r);
  // staff1 has today's check of 70 1234 (made by this test or earlier): a second vehicle is refused
  const mineToday = sql(`SELECT count(*) n FROM vehicle_inspections WHERE inspect_date = ${q(TODAY)} AND created_by = 'staff1'`)[0].n;
  if (!mineToday) {
    r = await staff('POST', '/api/vehicle-inspections', body('ZT-C1'));
    check('first vehicle of the day saved', r.st === 200, r);
  }
  r = await staff('POST', '/api/vehicle-inspections', body('ZT-C2'));
  check('a second vehicle the same day is refused', r.st === 409 && /วันละ 1 คัน/.test(r.j?.error), r);
  // fixing my own check stays possible (every item + mileage again)
  const mine = sql(`SELECT vi.id, v.plate FROM vehicle_inspections vi JOIN vehicles v ON v.id = vi.vehicle_id
                    WHERE vi.inspect_date = ${q(TODAY)} AND vi.created_by = 'staff1' AND vi.approved_at IS NULL LIMIT 1`)[0];
  if (mine) {
    r = await staff('POST', '/api/vehicle-inspections', { ...body(mine.plate, { mileage: '5001' }), id: mine.id, dman: 'EMP01' });
    check('my own check can still be fixed', r.st === 200, r);
    r = await staff('POST', '/api/vehicle-inspections', { ...body(mine.plate, { mileage: '' }), id: mine.id, dman: 'EMP01' });
    check('… but a fix also needs the mileage', r.st === 400, r);
  }
  // the team rule: only who saved a check, its D-Man or helpers may change it
  r = await staff('POST', '/api/vehicle-inspections', body('ZT-C1', { dman: 'EMP02' }));
  check('staff not in the team (not D-Man or helper) cannot save (403)', r.st === 403 && /D-Man หรือ Helper/.test(r.j?.error), r);
  r = await staff('POST', '/api/vehicle-inspections', { ...body('80-5678'), id: 'zt-other-team', dman: 'EMP03', h1: 'EMP01' });
  check("another team cannot edit a check by its id (403)", r.st === 403, r);
  r = await staff('POST', '/api/vehicle-inspections', { ...body('80-5678'), dman: 'EMP03', h1: 'EMP01' });
  check("another team cannot overwrite a vehicle already checked today (403)", r.st === 403, r);
  if (mine) {
    // one team a day: EMP03 is already in 80-5678's team today
    r = await staff('POST', '/api/vehicle-inspections', { ...body(mine.plate, { mileage: '5002' }), id: mine.id, h1: 'EMP03' });
    check("someone already in another vehicle's team today cannot be put in a second team (409)", r.st === 409 && /อยู่ในทีมรถ 80-5678 วันนี้แล้ว/.test(r.j?.error), r);
    // a check saved by someone else (an admin here) can be fixed by its team; then บันทึกโดย / แก้ไขล่าสุดโดย
    sql(`UPDATE vehicle_inspections SET created_by = 'super1', updated_by = 'super1' WHERE id = ${q(mine.id)}`);
    r = await staff('POST', '/api/vehicle-inspections', { ...body(mine.plate, { mileage: '5002' }), id: mine.id });
    check('the team can fix a check saved by someone else', r.st === 200, r);
  }
  r = await staff('GET', `/api/vehicle-inspections?date=${TODAY}`);
  const tcRow = mine ? r.j?.find?.((x) => x.id === mine.id) : null;
  if (mine) sql(`UPDATE vehicle_inspections SET created_by = 'staff1' WHERE id = ${q(mine.id)}`);
  const who = sql(`SELECT (SELECT coalesce(nullif(u.display_name, ''), e.name, u.id) FROM users u LEFT JOIN employees e ON e.id = u.employee_id WHERE u.id = 'staff1') b,
                          (SELECT coalesce(nullif(u.display_name, ''), e.name, u.id) FROM users u LEFT JOIN employees e ON e.id = u.employee_id WHERE u.id = 'super1') a`)[0];
  check('list shows who saved and who edited last (any account)', tcRow?.created_by === 'super1' && tcRow?.updated_by === 'staff1'
    && tcRow?.created_by_name === who.a && tcRow?.updated_by_name === who.b, tcRow && { c: tcRow.created_by_name, u: tcRow.updated_by_name, who });
  let e = dbErr(`INSERT INTO vehicle_inspections (id, inspect_date, vehicle_id, dman_id, created_by) VALUES ('zt-vc-nomile', ${q(TODAY)}, 'zt-veh-c2', 'EMP04', NULL)`);
  check('the database refuses a check without mileage (MILEAGE_REQUIRED)', e.includes('MILEAGE_REQUIRED'), e);
  // super1 saves one vehicle today (straight to the database), then a second one is refused
  sql(`INSERT INTO vehicles (id, plate, type, active) VALUES ('zt-veh-c3', 'ZT-C3', 'ทดสอบ', 1);
       INSERT INTO vehicle_inspections (id, inspect_date, inspect_time, vehicle_id, mileage, dman_id, created_by) VALUES ('zt-vc-one', ${q(TODAY)}, '08:00', 'zt-veh-c3', 1, 'EMP03', 'super1');`);
  e = dbErr(`INSERT INTO vehicle_inspections (id, inspect_date, vehicle_id, mileage, dman_id, created_by) VALUES ('zt-vc-two', ${q(TODAY)}, 'zt-veh-c2', 1, 'EMP04', 'super1')`);
  check('the database refuses a second vehicle for one account (ONE_VEHICLE_A_DAY)', e.includes('ONE_VEHICLE_A_DAY'), e);
  sql(`DELETE FROM vehicle_inspections WHERE id IN ('zt-vc-one', 'zt-vc-two')`);
}

/** photo file names: day-time taken + vehicle + slot (uploads go to the LOCAL R2 and are deleted again) */
async function photoTests(token) {
  section('photo file names');
  const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 0xff, 0xd9]);
  const up = async (qs) => {
    const r = await fetch(`${BASE}/api/photos?${qs}`, {
      method: 'POST', body: jpg,
      headers: { cookie: `__Host-pt_session=${token}`, 'content-type': 'image/jpeg', origin: BASE, 'x-requested-with': 'pretrip' },
    });
    return { st: r.status, j: await r.json().catch(() => null) };
  };
  const keys = [];
  const now = new Date(Date.now() + 7 * 3600_000).toISOString();
  const day = now.slice(0, 10);
  let r = await up(`date=${TODAY}&plate=${encodeURIComponent('70 1234')}&slot=front`);
  if (r.j?.key) keys.push(r.j.key);
  const re = new RegExp(`^${day.slice(0, 7)}/${day}/701234/${day.replace(/-/g, '')}-\\d{4}_701234_front_[0-9a-f]{6}\\.jpg$`);
  check('photo named month/day/vehicle/daytime_vehicle_slot_random', r.st === 201 && re.test(r.j?.key ?? ''), r);
  r = await up(`date=${TODAY}&plate=${encodeURIComponent('70 1234')}&slot=item07`);
  if (r.j?.key) keys.push(r.j.key);
  check('a failed-item photo is named itemNN', r.st === 201 && /_701234_item07_[0-9a-f]{6}\.jpg$/.test(r.j?.key ?? ''), r);
  r = await up(`date=${TODAY}&plate=ZT-NOPE&slot=front`);
  check('unknown vehicle refused', r.st === 400, r);
  r = await up(`date=${TODAY}&plate=${encodeURIComponent('70 1234')}&slot=../x`);
  check('bad slot refused', r.st === 400, r);
  r = await up(`date=${TODAY}`);
  if (r.j?.key) keys.push(r.j.key);
  check('an older page without plate still uploads (old name)', r.st === 201 && /^\d{4}-\d{2}\/\d{4}-\d{2}-\d{2}_[0-9a-f-]{36}\.jpg$/.test(r.j?.key ?? ''), r);
  const g = await fetch(`${BASE}/api/photos/${(keys[0] ?? '').split('/').map(encodeURIComponent).join('/')}`, { headers: { cookie: `__Host-pt_session=${token}` } });
  check('a new-name photo can be opened again', g.status === 200, g.status);
  const d = await api(token)('POST', '/api/photos/delete', { keys });
  check('test photos deleted', d.st === 200 && (d.j?.deleted ?? []).length === keys.length, d);
}

/** บันทึกเวลาร้านค้า: a store-front photo per store, shared by the vehicle's team (needs FEATURE_STORE_LOG=1 in .dev.vars) */
async function storePhotoTests(admin, staffToken, otherToken) {
  section('store photos (บันทึกเวลาร้านค้า)');
  const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 0xff, 0xd9]);
  const post = async (token, body, type = 'image/jpeg') => {
    const r = await fetch(`${BASE}/api/store-photos`, {
      method: 'POST', body,
      headers: { cookie: `__Host-pt_session=${token}`, 'content-type': type, origin: BASE, 'x-requested-with': 'pretrip' },
    });
    return { st: r.status, j: await r.json().catch(() => null) };
  };
  const image = (token, id) => fetch(`${BASE}/api/store-photos/${id}/image`, { headers: { cookie: `__Host-pt_session=${token}` } });
  const staff = api(staffToken), other = api(otherToken);

  let r = await staff('GET', '/api/store-photos');
  const plate = r.j?.check?.plate;
  check("staff see today's check of their team", r.st === 200 && !!plate && Array.isArray(r.j?.rows), r);
  const before = r.j?.rows?.length ?? 0;
  // same work rule as the old store timer: nothing before "เริ่มการทำงาน" (box บันทึกก่อนออกงาน)
  const hadTrip = sql(`SELECT id FROM trip_activities WHERE activity_date = ${q(TODAY)} AND vehicle_id = (SELECT id FROM vehicles WHERE plate = ${q(plate ?? '')})`)[0]?.id;
  if (!hadTrip) {
    r = await post(staffToken, jpg);
    check('no store before "เริ่มการทำงาน"', r.st === 400 && /เริ่มการทำงาน/.test(r.j?.error ?? ''), r);
    r = await staff('POST', '/api/trip-activities/start', { plate });
    if (r.j?.id) created.trips.push(r.j.id);
    check('work started for the store tests', r.st === 200 && !!r.j?.id, r);
  }
  const tripId = hadTrip ?? created.trips[0];
  const t0 = Date.now();
  r = await post(staffToken, jpg);
  if (r.j?.id) created.storePhotos.push(r.j.id);
  check('"เพิ่มร้านค้า": a photo is saved, time from the server', r.st === 201 && !!r.j?.id && Math.abs(Date.parse(r.j?.taken_at) - t0) < 60_000, r);
  const id = r.j?.id;
  r = await staff('GET', '/api/store-photos');
  check('the new store is in the team list', r.st === 200 && r.j?.rows?.length === before + 1 && r.j.rows.some((x) => x.id === id), r);
  const key = sql(`SELECT r2_key FROM store_photos WHERE id = ${q(id ?? '')}`)[0]?.r2_key ?? '';
  check('file kept apart from vehicle-check photos (stores/… name)', /^stores\/\d{4}-\d{2}\/\d{4}-\d{2}-\d{2}\/[^/]+\/\d{8}-\d{4}_[^_]+_store_[0-9a-f]{6}\.jpg$/.test(key), key);
  r = await other('GET', '/api/store-photos');
  check("another team does not see this vehicle's stores", r.st === 200 && !(r.j?.rows ?? []).some((x) => x.id === id), r);
  let g = await image(otherToken, id);
  check("another team cannot open the photo (403)", g.status === 403, g.status);
  g = await image(staffToken, id);
  check('the team can open the photo', g.status === 200 && (g.headers.get('content-type') ?? '').startsWith('image/jpeg'), g.status);
  g = await image(newSession('super1'), id);
  check('an admin can open the photo', g.status === 200, g.status);
  r = await admin('POST', '/api/store-photos', {});
  check('admin accounts cannot add stores (403)', r.st === 403, r);
  r = await post(staffToken, new TextEncoder().encode('not an image'), 'image/jpeg');
  check('a file that is not a picture is refused (415)', r.st === 415, r);
  r = await post(staffToken, new Uint8Array(0));
  check('an empty upload is refused', r.st === 400, r);
  const bad = (() => { try { sql(`INSERT INTO store_photos (id, photo_date, vehicle_id, vehicle_inspection_id, r2_key, content_type, size_bytes, taken_at)
      VALUES ('zt-sp-bad', ${q(PAST)}, (SELECT vehicle_id FROM store_photos WHERE id = ${q(id ?? '')}),
              (SELECT vehicle_inspection_id FROM store_photos WHERE id = ${q(id ?? '')}), 'stores/zt-bad.jpg', 'image/jpeg', 10, '2026-01-01T00:00:00Z')`); return 'inserted'; }
    catch (e) { return `${e.message} ${e.stdout ?? ''} ${e.stderr ?? ''}`; } })();
  check('database refuses a photo on another day than its check', /STORE_PHOTO_MISMATCH/.test(bad), bad);

  // inside the store: change the front photo, timer, before / after photos of the fridge and the rack
  const put = async (token, path, body = jpg, sid = id) => {
    const x = await fetch(`${BASE}/api/store-photos/${sid}${path}`, {
      method: 'PUT', body,
      headers: { cookie: `__Host-pt_session=${token}`, 'content-type': 'image/jpeg', origin: BASE, 'x-requested-with': 'pretrip' },
    });
    return { st: x.status, j: await x.json().catch(() => null) };
  };
  const keyNow = () => sql(`SELECT r2_key FROM store_photos WHERE id = ${q(id ?? '')}`)[0]?.r2_key;
  const oldKey = keyNow();
  r = await put(staffToken, '/image');
  check('the team can change the store-front photo; the arrival time stays',
    r.st === 200 && !!r.j?.photo_replaced_at && keyNow() !== oldKey && r.j?.taken_at === sql(`SELECT taken_at FROM store_photos WHERE id = ${q(id ?? '')}`)[0]?.taken_at, r);
  r = await put(otherToken, '/image');
  check("another team cannot change the store-front photo (403)", r.st === 403, r);

  r = await staff('POST', `/api/store-photos/${id}/end`, {});
  check('the timer cannot stop before it starts', r.st === 400, r);

  // วางกรวย + หนุนล้อ (migrations 0038–0039): 1–10 photos, the timer does not wait for them
  const addSafe = async (token, sid = id) => {
    const x = await fetch(`${BASE}/api/store-photos/${sid}/safety`, {
      method: 'POST', body: jpg,
      headers: { cookie: `__Host-pt_session=${token}`, 'content-type': 'image/jpeg', origin: BASE, 'x-requested-with': 'pretrip' },
    });
    return { st: x.status, j: await x.json().catch(() => null) };
  };
  if (SAFETY_ON) {
    r = await staff('POST', `/api/store-photos/${id}/start`, {});
    check('safety: the timer starts without a cone / wheel-chock photo', r.st === 200 && !!r.j?.started_at, r);
    sql(`UPDATE store_photos SET started_at = NULL WHERE id = ${q(id ?? '')}`);
    r = await addSafe(otherToken);
    check("safety: another team cannot add a photo (403)", r.st === 403, r);
    r = await addSafe(staffToken);
    check('safety: first photo saved, listed with the store', r.st === 200 && r.j?.safety?.length === 1 && /^[0-9a-f]{32}$/.test(r.j.safety[0].id), r);
    const sKey = sql(`SELECT r2_key FROM store_safety_photos WHERE store_photo_id = ${q(id ?? '')}`)[0]?.r2_key ?? '';
    check('safety: kept in store_safety_photos, file name stores/…_safety_…', /^stores\/.+_safety_[0-9a-f]{6}\.jpg$/.test(sKey), sKey);
    r = await addSafe(staffToken);
    check('safety: more photos can be added', r.st === 200 && r.j?.safety?.length === 2, r);
    g = await fetch(`${BASE}/api/store-photos/${id}/safety/${r.j?.safety?.[0]?.id}`, { headers: { cookie: `__Host-pt_session=${staffToken}` } });
    check('safety: the team can open a photo', g.status === 200, g.status);
    g = await fetch(`${BASE}/api/store-photos/${id}/safety/${r.j?.safety?.[0]?.id}`, { headers: { cookie: `__Host-pt_session=${otherToken}` } });
    check("safety: another team cannot open it (403)", g.status === 403, g.status);
    // at most 10 per store (Worker + database)
    const fill = [];
    for (let k = 0; k < 8; k++) fill.push(`(${q(id ?? '')}, 'stores/zt-safe-${k}.jpg', 'image/jpeg', 10, '2026-01-01T00:00:00Z')`);
    sql(`INSERT INTO store_safety_photos (store_photo_id, r2_key, content_type, size_bytes, taken_at) VALUES ${fill.join(', ')}`);
    r = await addSafe(staffToken);
    check('safety: an 11th photo is refused (409)', r.st === 409, r);
    const over = (() => { try { sql(`INSERT INTO store_safety_photos (store_photo_id, r2_key, content_type, size_bytes, taken_at) VALUES (${q(id ?? '')}, 'stores/zt-safe-x.jpg', 'image/jpeg', 10, '2026-01-01T00:00:00Z')`); return 'inserted'; }
      catch (e) { return `${e.message} ${e.stdout ?? ''} ${e.stderr ?? ''}`; } })();
    check('safety: database refuses an 11th photo', /STORE_SAFETY_MAX/.test(over), over);
    sql(`DELETE FROM store_safety_photos WHERE r2_key LIKE 'stores/zt-safe-%'`);
  } else {
    r = await addSafe(staffToken);
    check('switch off: no safety photo API (404)', r.st === 404, r);
    r = await staff('GET', '/api/store-photos');
    check('switch off: the store list carries no safety photos', (r.j?.rows ?? []).every((x) => x.safety === null), r.j?.rows?.map((x) => x.safety));
  }
  r = await staff('POST', `/api/store-photos/${id}/start`, {});
  check('timer inside the store starts (server time)', r.st === 200 && Math.abs(Date.parse(r.j?.started_at) - Date.now()) < 60_000 && !r.j?.ended_at, r);
  r = await staff('POST', `/api/store-photos/${id}/start`, {});
  check('the timer cannot start twice', r.st === 409, r);
  if (SAFETY_ON) {
    const ids = sql(`SELECT id FROM store_safety_photos WHERE store_photo_id = ${q(id ?? '')} ORDER BY taken_at`).map((x) => x.id);
    r = await staff('DELETE', `/api/store-photos/${id}/safety/${ids[0]}`);
    check('safety: while timing, one of two photos can be deleted', r.st === 200 && r.j?.safety?.length === 1, r);
    r = await staff('DELETE', `/api/store-photos/${id}/safety/${ids[1]}`);
    check('safety: the last one can be deleted too', r.st === 200 && r.j?.safety?.length === 0, r);
    r = await staff('DELETE', `/api/store-photos/${id}/safety/${ids[0]}`);
    check('safety: deleting it again says it is gone (404)', r.st === 404, r);
  }
  r = await post(staffToken, jpg);
  if (r.j?.id) created.storePhotos.push(r.j.id);
  check('the next store cannot be added while this store is being timed', r.st === 409 && /ร้านที่ \d+/.test(r.j?.error ?? ''), r);
  if (!hadTrip) {
    r = await staff('POST', `/api/trip-activities/${tripId}/end`, {});
    check('"จบงาน" waits for the running store timer', r.st === 409 && /ยังจับเวลาร้านที่/.test(r.j?.error ?? ''), r);
  }
  r = await other('POST', `/api/store-photos/${id}/end`, {});
  check("another team cannot stop this store's timer (403)", r.st === 403, r);
  r = await staff('POST', `/api/store-photos/${id}/end`, {});
  check('timer stops', r.st === 200 && !!r.j?.ended_at, r);
  r = await staff('POST', `/api/store-photos/${id}/resume`, {});
  check('"กดหยุดผิด": the timer runs again', r.st === 200 && !!r.j?.started_at && r.j?.ended_at === null, r);
  r = await staff('POST', `/api/store-photos/${id}/end`, {});
  check('timer stops again', r.st === 200 && !!r.j?.ended_at, r);

  r = await put(staffToken, '/equipment/fridge_before');
  check('fridge "before" photo saved', r.st === 200 && !!r.j?.equipment?.fridge_before?.taken_at, r);
  const eqKey = () => sql(`SELECT r2_key FROM store_equipment_photos WHERE store_photo_id = ${q(id ?? '')} AND slot = 'fridge_before'`)[0]?.r2_key;
  const k1 = eqKey();
  r = await put(staffToken, '/equipment/fridge_before');
  check('taking it again replaces it (one photo per slot)', r.st === 200 && eqKey() !== k1
    && sql(`SELECT count(*) AS n FROM store_equipment_photos WHERE store_photo_id = ${q(id ?? '')}`)[0]?.n === 1, r);
  r = await put(staffToken, '/equipment/rack_after');
  check('rack "after" photo saved; the list shows both', r.st === 200 && Object.keys(r.j?.equipment ?? {}).sort().join() === 'fridge_before,rack_after', r);
  r = await put(staffToken, '/equipment/oven_before');
  check('an unknown photo slot is refused', r.st === 404, r);
  r = await put(otherToken, '/equipment/rack_before');
  check("another team cannot add equipment photos (403)", r.st === 403, r);
  g = await fetch(`${BASE}/api/store-photos/${id}/equipment/fridge_before`, { headers: { cookie: `__Host-pt_session=${staffToken}` } });
  check('the team can open an equipment photo', g.status === 200, g.status);
  g = await fetch(`${BASE}/api/store-photos/${id}/equipment/fridge_before`, { headers: { cookie: `__Host-pt_session=${otherToken}` } });
  check("another team cannot open an equipment photo (403)", g.status === 403, g.status);
  const backwards = (() => { try { sql(`UPDATE store_photos SET ended_at = '2000-01-01T00:00:00Z' WHERE id = ${q(id ?? '')}`); return 'updated'; }
    catch (e) { return `${e.message} ${e.stdout ?? ''} ${e.stderr ?? ''}`; } })();
  check('database refuses a stop time before the start', /STORE_TIMER/.test(backwards), backwards);

  // "ลบ" under every photo: an equipment photo, or the store-front photo = the whole store
  const fileExists = (k) => { try { wrangler(['r2', 'object', 'get', `pretrip-inspection-photos-haadtip/${k}`, '--local', '--pipe']); return true; } catch { return false; } };
  const rackKey = sql(`SELECT r2_key FROM store_equipment_photos WHERE store_photo_id = ${q(id ?? '')} AND slot = 'rack_after'`)[0]?.r2_key;
  r = await other('DELETE', `/api/store-photos/${id}/equipment/rack_after`);
  check("another team cannot delete an equipment photo (403)", r.st === 403, r);
  r = await staff('DELETE', `/api/store-photos/${id}/equipment/rack_after`);
  check('the team deletes an equipment photo (row and file)', r.st === 200 && !r.j?.equipment?.rack_after && !!rackKey && !fileExists(rackKey), r);
  r = await staff('DELETE', `/api/store-photos/${id}/equipment/rack_after`);
  check('deleting it again says it is gone (404)', r.st === 404, r);
  // "ลบ" the store-front photo: only the photo goes — the store, arrival time, timer and equipment photos stay
  const frontKey = keyNow();
  const before2 = sql(`SELECT taken_at, started_at, ended_at FROM store_photos WHERE id = ${q(id ?? '')}`)[0];
  r = await other('DELETE', `/api/store-photos/${id}/image`);
  check("another team cannot delete the store-front photo (403)", r.st === 403, r);
  r = await staff('DELETE', `/api/store-photos/${id}/image`);
  const after2 = sql(`SELECT r2_key, taken_at, started_at, ended_at, (SELECT count(*) FROM store_equipment_photos WHERE store_photo_id = ${q(id ?? '')}) AS eq
                        FROM store_photos WHERE id = ${q(id ?? '')}`)[0];
  check('deleting the store-front photo keeps the store (arrival, timer, equipment); the file is gone',
    r.st === 200 && r.j?.has_photo === false && !!after2 && after2.r2_key === null && after2.taken_at === before2?.taken_at
    && after2.started_at === before2?.started_at && after2.ended_at === before2?.ended_at && after2.eq === 1 && !!frontKey && !fileExists(frontKey), { r, after2 });
  g = await image(staffToken, id);
  check('a store without a front photo answers 404 for the picture', g.status === 404, g.status);
  r = await staff('DELETE', `/api/store-photos/${id}/image`);
  check('deleting it again says it is gone (404)', r.st === 404, r);
  r = await staff('GET', '/api/store-photos');
  check('the store is still in the team list', r.st === 200 && (r.j?.rows ?? []).some((x) => x.id === id && x.has_photo === false), r);
  r = await put(staffToken, '/image');
  check('a new store-front photo can be taken after deleting', r.st === 200 && r.j?.has_photo === true && !!keyNow(), r);

  // ประเภทร้าน + จำนวนลังที่ต้องส่ง
  r = await staff('PATCH', `/api/store-photos/${id}`, { store_type: 'wholesale', cases: '25' });
  check('store type and cases saved', r.st === 200 && r.j?.store_type === 'wholesale' && r.j?.cases === 25, r);
  r = await staff('GET', '/api/store-photos');
  check('the team list shows the store type and cases', (r.j?.rows ?? []).some((x) => x.id === id && x.store_type === 'wholesale' && x.cases === 25), r);
  r = await staff('PATCH', `/api/store-photos/${id}`, { store_type: 'bar', cases: 5 });
  check('an unknown store type is refused', r.st === 400, r);
  r = await staff('PATCH', `/api/store-photos/${id}`, { store_type: 'hotel', cases: '-3' });
  check('cases must be a whole number', r.st === 400, r);
  r = await other('PATCH', `/api/store-photos/${id}`, { store_type: 'hotel', cases: 1 });
  check("another team cannot change the store info (403)", r.st === 403, r);
  r = await staff('PATCH', `/api/store-photos/${id}`, { store_type: '', cases: '' });
  check('both can be cleared again', r.st === 200 && r.j?.store_type === null && r.j?.cases === null, r);
  const badType = (() => { try { sql(`UPDATE store_photos SET store_type = 'bar' WHERE id = ${q(id ?? '')}`); return 'updated'; } catch (e) { return `${e.message} ${e.stdout ?? ''} ${e.stderr ?? ''}`; } })();
  check('database refuses an unknown store type', /CHECK|constraint/i.test(badType), badType);

  // ยกเลิกร้าน (migration 0034): a new store, timer running, then cancelled with a reason
  r = await post(staffToken, jpg);
  if (r.j?.id) created.storePhotos.push(r.j.id);
  const cx = r.j?.id;
  check('another store can be added', r.st === 201 && !!cx, r);
  if (SAFETY_ON) await addSafe(staffToken, cx);
  await staff('POST', `/api/store-photos/${cx}/start`, {});
  r = await staff('POST', `/api/store-photos/${cx}/cancel`, {});
  check('cancel needs a reason (400)', r.st === 400, r);
  r = await staff('POST', `/api/store-photos/${cx}/cancel`, { reason: 'other', note: '  ' });
  check('"อื่นๆ" needs a note (400)', r.st === 400, r);
  r = await other('POST', `/api/store-photos/${cx}/cancel`, { reason: 'closed' });
  check('another team cannot cancel the store (403)', r.st === 403, r);
  r = await staff('POST', `/api/store-photos/${cx}/cancel`, { reason: 'no_receiver', note: 'โทรแล้วไม่รับ' });
  check('cancel: reason + note kept, server time, the running timer stops',
    r.st === 200 && r.j?.cancel?.reason === 'no_receiver' && r.j?.cancel?.note === 'โทรแล้วไม่รับ' && !!r.j?.cancel?.by && !!r.j?.ended_at, r);
  r = await staff('GET', '/api/store-photos');
  check('a cancelled store stays in the team list', r.j?.rows?.some((x) => x.id === cx && x.cancel), r.j?.rows?.map((x) => x.cancel));
  r = await staff('PATCH', `/api/store-photos/${cx}`, { store_type: 'hotel', cases: 1 });
  check('a cancelled store cannot change (409)', r.st === 409 && /ยกเลิก/.test(r.j?.error ?? ''), r);
  r = await staff('POST', `/api/store-photos/${cx}/resume`, {});
  check('nor restart its timer (409)', r.st === 409, r);
  r = await staff('POST', `/api/store-photos/${cx}/cancel`, { reason: 'closed' });
  check('cancelling twice → 409', r.st === 409, r);
  r = await admin('GET', `/api/admin/store-log?from=${TODAY}&to=${TODAY}`);
  check('admin sees the cancel with its reason', r.st === 200 && r.j?.days?.some((d) => d.stores.some((s) => s.id === cx && s.cancel?.reason === 'no_receiver')), r.j?.days?.length);
  r = await staff('POST', `/api/store-photos/${cx}/uncancel`, {});
  check('"กดผิด" clears the cancel', r.st === 200 && r.j?.cancel === null, r);
  r = await staff('POST', `/api/store-photos/${cx}/uncancel`, {});
  check('clearing again → 409', r.st === 409, r);
  const badCancel = (() => { try { sql(`UPDATE store_photos SET cancelled_at = '2026-01-01T00:00:00Z' WHERE id = ${q(cx ?? '')}`); return 'updated'; } catch (e) { return `${e.message} ${e.stdout ?? ''} ${e.stderr ?? ''}`; } })();
  check('database refuses a cancel without a reason', /STORE_CANCEL/.test(badCancel), badCancel);
  r = await staff('POST', `/api/store-photos/${cx}/cancel`, { reason: 'mistake' });
  check('cancel again (leaves no running timer for "จบงาน")', r.st === 200 && r.j?.cancel?.reason === 'mistake', r);

  // after "จบงาน" nothing changes any more
  if (!hadTrip) {
    giveMileage(tripId);
    r = await staff('POST', `/api/trip-activities/${tripId}/end`, {});
    check('work ends once no store is being timed', r.st === 200, r);
    r = await put(staffToken, '/equipment/rack_before');
    check('after "จบงาน" store photos cannot change (409)', r.st === 409 && /จบงาน/.test(r.j?.error ?? ''), r);
    r = await post(staffToken, jpg);
    if (r.j?.id) created.storePhotos.push(r.j.id);
    check('after "จบงาน" no store can be added (409)', r.st === 409, r);
  }
}

/** รูปทีม PPE (migration 0035): a team photo is required to save PPE; replacing it removes the old file */
async function ppePhotoTests(staffToken) {
  section('PPE team photo (รูปทีม)');
  const staff = api(staffToken);
  const had = sql(`SELECT count(*) AS n FROM ppe_inspections WHERE inspect_date = ${q(TODAY)} AND employee_id = 'EMP01'`)[0]?.n;
  const hadPhoto = sql(`SELECT r2_key FROM ppe_team_photos WHERE inspect_date = ${q(TODAY)} AND vehicle_id = (SELECT id FROM vehicles WHERE plate = '70 1234')`)[0];
  if (had || hadPhoto) { check('PPE photo tests skipped (PPE already saved today in this database)', true); return; }
  created.ppe = true;
  const code = sql(`SELECT code FROM ppe_items WHERE active = 1 ORDER BY sort_order LIMIT 1`)[0]?.code;
  if (SWITCHES_OFF) {
    // switched off (live): PPE saves without a team photo, a photo sent anyway is ignored
    let r = await staff('POST', '/api/ppe-inspections', { date: TODAY, plate: '70 1234', inspector: 'EMP01', rows: { EMP01: { [code]: 1 } } });
    check('switch off: PPE saves without a team photo', r.st === 200, r);
    r = await staff('POST', '/api/ppe-inspections', { date: TODAY, plate: '70 1234', inspector: 'EMP01', rows: { EMP01: { [code]: 1 } }, photo: `2026-12/${TODAY}/x_ppe_1.jpg` });
    check('switch off: a photo sent anyway is ignored (no row)', r.st === 200 && !sql(`SELECT 1 AS x FROM ppe_team_photos WHERE inspect_date = ${q(TODAY)}`).length, r);
    return;
  }
  const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 0xff, 0xd9]);
  const up = async (slot) => {
    const r = await fetch(`${BASE}/api/photos?date=${TODAY}&plate=${encodeURIComponent('70 1234')}&slot=${slot}`, {
      method: 'POST', body: jpg, headers: { cookie: `__Host-pt_session=${staffToken}`, 'content-type': 'image/jpeg', origin: BASE, 'x-requested-with': 'pretrip' },
    });
    return (await r.json().catch(() => null))?.key;
  };
  const photo = (k) => fetch(`${BASE}/api/photos/${(k ?? '').split('/').map(encodeURIComponent).join('/')}`, { headers: { cookie: `__Host-pt_session=${staffToken}` } });
  const body = (extra = {}) => ({ date: TODAY, plate: '70 1234', inspector: 'EMP01', rows: { EMP01: { [code]: 1 } }, ...extra });

  let r = await staff('POST', '/api/ppe-inspections', body());
  check('PPE cannot be saved without a team photo (400)', r.st === 400 && /รูปทีม/.test(r.j?.error ?? ''), r);
  const wrong = await up('front');
  created.photos = [...(created.photos ?? []), wrong];
  r = await staff('POST', '/api/ppe-inspections', body({ photo: wrong }));
  check('a vehicle photo is not accepted as the team photo (400)', r.st === 400, r);
  const k1 = await up('ppe');
  r = await staff('POST', '/api/ppe-inspections', body({ photo: k1 }));
  check('PPE saved with a team photo', r.st === 200 && r.j?.count === 1, r);
  r = await staff('GET', `/api/ppe-inspections?date=${TODAY}`);
  check('the PPE row carries its team photo', r.j?.find?.((x) => x.employee_id === 'EMP01')?.team_photo === k1, r.j);
  r = await staff('POST', '/api/ppe-inspections', body());
  check('saving again without a new photo keeps the saved one', r.st === 200, r);
  const k2 = await up('ppe');
  r = await staff('POST', '/api/ppe-inspections', body({ photo: k2 }));
  const gone = await photo(k1);
  check('a new team photo replaces the old one (old file removed)', r.st === 200 && gone.status === 404
    && sql(`SELECT r2_key FROM ppe_team_photos WHERE inspect_date = ${q(TODAY)}`)[0]?.r2_key === k2, { st: r.st, old: gone.status });
}

/** ส่งมอบเงินที่สาขา: one server-time stamp per work day, team only, "กดผิด" removes it (runs after the store tests ended the work) */
async function moneyTests(admin, staffToken, otherToken) {
  section('money handover (ส่งมอบเงินที่สาขา)');
  const staff = api(staffToken), other = api(otherToken);
  const trip = sql(`SELECT id, work_started_at, work_ended_at FROM trip_activities WHERE activity_date = ${q(TODAY)} AND vehicle_id = (SELECT id FROM vehicles WHERE plate = '70 1234')`)[0];
  if (!trip) { check('a work day exists for the money tests', false, 'no trip for 70 1234 today'); return; }
  const path = `/api/trip-activities/${trip.id}/money`;
  const had = sql(`SELECT handed_at FROM trip_money_handovers WHERE trip_activity_id = ${q(trip.id)}`)[0];
  if (had) { check('no stamp left from before (skipped: a real stamp exists today)', true); return; }

  let r = await staff('GET', path);
  check('no stamp yet → null', r.st === 200 && r.j?.money === null, r);
  const t0 = Date.now();
  r = await staff('POST', path);
  check('stamp = server time now, with who pressed it', r.st === 200 && Math.abs(Date.parse(r.j?.money?.handed_at) - t0) < 60_000 && /^\d{2}:\d{2}$/.test(r.j?.money?.time ?? '') && !!r.j?.money?.by, r);
  if (trip.work_ended_at) check('allowed after "จบงาน" too', r.st === 200, r);
  r = await staff('POST', path);
  check('a second press is refused (409), the first time stays', r.st === 409 && /ส่งมอบเงินไปแล้ว/.test(r.j?.error ?? ''), r);
  check('one row per work day', sql(`SELECT count(*) AS n FROM trip_money_handovers WHERE trip_activity_id = ${q(trip.id)}`)[0]?.n === 1);
  r = await other('POST', path);
  check('another team cannot stamp (403)', r.st === 403, r);
  r = await other('GET', path);
  check('another team cannot read it (403)', r.st === 403, r);
  r = await other('DELETE', path);
  check('another team cannot remove it (403)', r.st === 403, r);
  r = await admin('GET', path);
  check('admin can read it', r.st === 200 && !!r.j?.money, r);
  r = await admin('DELETE', path);
  check('admin cannot remove it (staff only)', r.st === 403, r);
  r = await staff('DELETE', path);
  check('"กดผิด" removes the stamp', r.st === 200 && r.j?.money === null, r);
  check('row gone, audit kept', sql(`SELECT (SELECT count(*) FROM trip_money_handovers WHERE trip_activity_id = ${q(trip.id)}) AS n,
      (SELECT count(*) FROM audit_log WHERE entity = 'trip_money_handovers' AND entity_id = ${q(trip.id)}) AS a`)[0]?.a >= 2);
  r = await staff('DELETE', path);
  check('removing again → 404', r.st === 404, r);
  r = await staff('POST', path);
  check('can be pressed again after "กดผิด"', r.st === 200 && !!r.j?.money, r);
  r = await staff('POST', '/api/trip-activities/no-such-trip/money');
  check('unknown work day → 404', r.st === 404, r);
  // leave nothing behind on a work day the tests did not create
  if (!created.trips.includes(trip.id)) sql(`DELETE FROM trip_money_handovers WHERE trip_activity_id = ${q(trip.id)}`);
}

/** ถึงสาขา (trip_branch_arrivals, migration 0036): same stamp rules as the money handover */
async function arriveTests(admin, staffToken, otherToken) {
  section('branch arrival (ถึงสาขา)');
  const staff = api(staffToken), other = api(otherToken);
  const trip = sql(`SELECT id FROM trip_activities WHERE activity_date = ${q(TODAY)} AND vehicle_id = (SELECT id FROM vehicles WHERE plate = '70 1234')`)[0];
  if (!trip) { check('a work day exists for the arrival tests', false, 'no trip for 70 1234 today'); return; }
  const path = `/api/trip-activities/${trip.id}/arrive`;
  if (SWITCHES_OFF) {
    const r = await staff('POST', path);
    check('switch off: the ถึงสาขา API answers 404', r.st === 404, r);
    const g = await admin('GET', `/api/admin/store-log?from=${TODAY}&to=${TODAY}`);
    check('switch off: the admin store log says arrive = false', g.st === 200 && g.j?.arrive === false, g.j?.arrive);
    return;
  }
  if (sql(`SELECT 1 AS x FROM trip_branch_arrivals WHERE trip_activity_id = ${q(trip.id)}`).length) { check('no arrival left from before (skipped: a real stamp exists today)', true); return; }
  let r = await staff('GET', path);
  check('no arrival yet → null', r.st === 200 && r.j?.arrive === null, r);
  const t0 = Date.now();
  r = await staff('POST', path);
  check('arrival = server time now, with who pressed it', r.st === 200 && Math.abs(Date.parse(r.j?.arrive?.arrived_at) - t0) < 60_000 && /^\d{2}:\d{2}$/.test(r.j?.arrive?.time ?? '') && !!r.j?.arrive?.by, r);
  r = await staff('POST', path);
  check('a second press is refused (409)', r.st === 409 && /ถึงสาขาไปแล้ว/.test(r.j?.error ?? ''), r);
  r = await other('POST', path);
  check('another team cannot stamp the arrival (403)', r.st === 403, r);
  r = await admin('GET', path);
  check('admin can read the arrival', r.st === 200 && !!r.j?.arrive, r);
  r = await admin('DELETE', path);
  check('admin cannot remove the arrival (staff only)', r.st === 403, r);
  r = await staff('DELETE', path);
  check('"กดผิด" removes the arrival, audit kept', r.st === 200 && r.j?.arrive === null
    && sql(`SELECT count(*) AS a FROM audit_log WHERE entity = 'trip_branch_arrivals' AND entity_id = ${q(trip.id)}`)[0]?.a >= 2, r);
  r = await staff('POST', path);
  check('the arrival can be pressed again', r.st === 200 && !!r.j?.arrive, r);
  // kept for the store log test; removed there when the tests did not create this work day
}

/** เลขไมล์กลับถึงสาขา (trip_return_mileages, migration 0037) + admin "จบงานแทน" */
async function mileageTests(admin, staffToken, otherToken) {
  section('return mileage (เลขไมล์กลับถึงสาขา) + admin end');
  const staff = api(staffToken), other = api(otherToken);
  // own vehicles: ZT-M1 (morning mileage 1000) and ZT-M2, both started by staff1 today
  const emp = sql(`SELECT id FROM employees WHERE active = 1 AND id NOT IN (SELECT dman_id FROM vehicle_inspections WHERE inspect_date = ${q(TODAY)})
      AND id NOT IN (SELECT employee_id FROM users WHERE id IN ('staff1', 'staff2') AND employee_id IS NOT NULL) ORDER BY id LIMIT 1`)[0]?.id;
  const startIso = new Date(Date.parse(`${TODAY}T00:00:30+07:00`)).toISOString();
  sql(`INSERT INTO vehicles (id, plate, type, active) VALUES ('zt-veh-m1', 'ZT-M1', 'ทดสอบ', 1), ('zt-veh-m2', 'ZT-M2', 'ทดสอบ', 1);
       INSERT INTO vehicle_inspections (id, inspect_date, inspect_time, vehicle_id, mileage, dman_id) VALUES
         ('zt-m1-check', ${q(TODAY)}, '08:00', 'zt-veh-m1', 1000, ${q(emp)}), ('zt-m2-check', ${q(TODAY)}, '08:00', 'zt-veh-m2', 2000, ${q(emp)});
       INSERT INTO trip_activities (id, activity_date, vehicle_id, dman_id, vehicle_inspection_id, created_by, updated_by, work_started_at, work_started_by) VALUES
         ('zt-m1-trip', ${q(TODAY)}, 'zt-veh-m1', ${q(emp)}, 'zt-m1-check', 'staff1', 'staff1', ${q(startIso)}, 'staff1'),
         ('zt-m2-trip', ${q(TODAY)}, 'zt-veh-m2', ${q(emp)}, 'zt-m2-check', 'staff1', 'staff1', ${q(startIso)}, 'staff1');`);
  const path = '/api/trip-activities/zt-m1-trip/return-mileage';
  if (SWITCHES_OFF) {
    let r = await staff('GET', path);
    check('switch off: the return-mileage API answers 404', r.st === 404, r);
    r = await admin('GET', `/api/vehicle-inspections?date=${TODAY}`);
    check('switch off: the vehicle list carries no return mileage', Array.isArray(r.j) && r.j.every((x) => !('ret' in x) && !('trip' in x)), r.st);
    r = await admin('POST', '/api/admin/trip-activities/zt-m2-trip/end', {});
    check('switch off: admin "จบงานแทน" answers 404', r.st === 404, r);
    r = await staff('POST', '/api/trip-activities/zt-m1-trip/end', {});
    check('switch off: "จบงาน" needs no return mileage', r.st === 200, r);
    return;
  }
  const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 0xff, 0xd9]);
  const up = async (slot) => {
    const res = await fetch(`${BASE}/api/photos?date=${TODAY}&plate=ZT-M1&slot=${slot}`, {
      method: 'POST', body: jpg, headers: { cookie: `__Host-pt_session=${staffToken}`, 'content-type': 'image/jpeg', origin: BASE, 'x-requested-with': 'pretrip' },
    });
    const k = (await res.json().catch(() => null))?.key;
    if (k) created.odo = [...(created.odo ?? []), k];
    return k;
  };
  let r = await staff('GET', path);
  check('no return mileage yet; the morning mileage comes with it', r.st === 200 && r.j?.ret === null && r.j?.start_mileage === 1000, r);
  r = await staff('POST', '/api/trip-activities/zt-m1-trip/end', {});
  check('"จบงาน" refused without the return mileage (409)', r.st === 409 && /เลขไมล์กลับ/.test(r.j?.error ?? ''), r);
  r = await staff('PUT', path, { mileage: 1085 });
  check('the first save needs the dashboard photo (400)', r.st === 400 && /รูปหน้าปัด/.test(r.j?.error ?? ''), r);
  const k1 = await up('odometer');
  check('dashboard photo uploaded (slot odometer)', !!k1 && k1.includes('_odometer_'), k1);
  r = await staff('PUT', path, { mileage: 999, photo: k1 });
  check('mileage below the morning check is refused (400)', r.st === 400 && /น้อยกว่า/.test(r.j?.error ?? ''), r);
  r = await staff('PUT', path, { mileage: '12a', photo: k1 });
  check('mileage must be a whole number (400)', r.st === 400, r);
  const wrong = await up('ppe');
  r = await staff('PUT', path, { mileage: 1085, photo: wrong });
  check('a photo that is not a dashboard photo is refused (400)', r.st === 400, r);
  r = await staff('PUT', path, { mileage: 1085, photo: k1 });
  check('saved: distance = return − morning', r.st === 200 && r.j?.ret?.mileage === 1085 && r.j?.ret?.distance === 85 && r.j?.ret?.photo === k1 && !!r.j?.ret?.by, r);
  r = await other('PUT', path, { mileage: 1090, photo: k1 });
  check('another team cannot save it (403)', r.st === 403, r);
  r = await admin('GET', path);
  check('admin can read it', r.st === 200 && r.j?.ret?.mileage === 1085, r);
  r = await staff('PUT', path, { mileage: 1090 });
  check('a correction keeps the saved photo', r.st === 200 && r.j?.ret?.distance === 90 && r.j?.ret?.photo === k1, r);
  const k2 = await up('odometer');
  r = await staff('PUT', path, { mileage: 1090, photo: k2 });
  check('a new photo replaces the old one', r.st === 200 && r.j?.ret?.photo === k2, r);
  check('one row per work day, audit kept', sql(`SELECT (SELECT count(*) FROM trip_return_mileages WHERE trip_activity_id = 'zt-m1-trip') AS n,
      (SELECT count(*) FROM audit_log WHERE entity = 'trip_return_mileages' AND entity_id = 'zt-m1-trip') AS a`)[0]?.n === 1);
  r = await staff('POST', '/api/trip-activities/zt-m1-trip/end', {});
  check('"จบงาน" works once the return mileage is saved', r.st === 200, r);
  r = await admin('GET', `/api/vehicle-inspections?date=${TODAY}`);
  const row = r.j?.find?.((x) => x.plate === 'ZT-M1');
  check('vehicle status list: morning / return mileage, distance and the work day', row?.mileage === 1000 && row?.ret?.mileage === 1090
    && row?.ret?.distance === 90 && row?.ret?.photo === k2 && row?.trip?.id === 'zt-m1-trip' && !!row?.trip?.work_ended_at, row && { ret: row.ret, trip: row.trip });
  const m2 = r.j?.find?.((x) => x.plate === 'ZT-M2');
  check('… a vehicle not back yet: no return mileage, work not ended', m2?.ret === null && m2?.trip?.work_ended_at === null, m2 && { ret: m2.ret, trip: m2.trip });

  // admin "จบงานแทน" (ZT-M2: started, never ended, no return mileage)
  const endPath = '/api/admin/trip-activities/zt-m2-trip/end';
  r = await staff('POST', endPath, {});
  check('staff cannot use admin "จบงานแทน" (403)', r.st === 403, r);
  // the only rule: a store whose timer still runs
  sql(`INSERT INTO store_photos (id, photo_date, vehicle_id, vehicle_inspection_id, taken_at, started_at, trip_activity_id)
       VALUES ('zt-m2-store', ${q(TODAY)}, 'zt-veh-m2', 'zt-m2-check', ${q(new Date().toISOString())}, ${q(new Date().toISOString())}, 'zt-m2-trip')`);
  r = await admin('POST', endPath, {});
  check('a store still being timed keeps it refused (409)', r.st === 409 && /จับเวลาค้าง/.test(r.j?.error ?? ''), r);
  // end time = the team's last saved time that day (here the store's timer stop), not the moment the admin presses
  const ago = (h) => new Date(Date.now() - h * 3_600_000).toISOString();
  const lastStop = ago(1);
  sql(`UPDATE trip_activities SET work_started_at = ${q(ago(3))} WHERE id = 'zt-m2-trip'`);
  sql(`UPDATE store_photos SET taken_at = ${q(ago(2))}, started_at = ${q(ago(1.5))}, ended_at = ${q(lastStop)} WHERE id = 'zt-m2-store'`);
  r = await admin('POST', endPath, {});
  check('admin ends the work day at the last saved time (timer stop), without a return mileage',
    r.st === 200 && r.j?.work_ended_at === lastStop, { r, lastStop });
  check('… stamped with the admin', sql(`SELECT work_ended_by AS b FROM trip_activities WHERE id = 'zt-m2-trip'`)[0]?.b === 'super1');
  // nothing saved after the start (today): now
  sql(`DELETE FROM store_photos WHERE id = 'zt-m2-store'`);
  sql(`UPDATE trip_activities SET work_ended_at = NULL, work_ended_by = NULL WHERE id = 'zt-m2-trip'`);
  const t0 = Date.now();
  r = await admin('POST', endPath, {});
  check('nothing saved after the start today: ends now', r.st === 200 && Math.abs(Date.parse(r.j?.work_ended_at) - t0) < 60_000, r);
  r = await admin('POST', endPath, {});
  check('ending again → 409', r.st === 409, r);
}

/** switch FEATURE_PPE_FIRST: a vehicle check is approved only once the whole crew's PPE is saved that day */
async function ppeFirstTests(admin) {
  section('PPE before approval (FEATURE_PPE_FIRST)');
  const free = sql(`SELECT id FROM employees WHERE active = 1
      AND id NOT IN (SELECT dman_id FROM vehicle_inspections WHERE inspect_date = ${q(TODAY)})
      AND id NOT IN (SELECT helper1_id FROM vehicle_inspections WHERE inspect_date = ${q(TODAY)} AND helper1_id IS NOT NULL)
      AND id NOT IN (SELECT employee_id FROM ppe_inspections WHERE inspect_date = ${q(TODAY)})
      AND id NOT IN (SELECT employee_id FROM users WHERE id IN ('staff1', 'staff2') AND employee_id IS NOT NULL)
    ORDER BY id LIMIT 2`).map((x) => x.id);
  if (free.length < 2) { check('two free employees for the PPE-first tests', false, free); return; }
  const [d, h] = free;
  sql(`INSERT INTO vehicles (id, plate, type, active) VALUES ('zt-veh-p1', 'ZT-P1', 'ทดสอบ', 1);
       INSERT INTO vehicle_inspections (id, inspect_date, inspect_time, vehicle_id, mileage, dman_id, helper1_id)
         VALUES ('zt-p1-check', ${q(TODAY)}, '08:00', 'zt-veh-p1', 100, ${q(d)}, ${q(h)});`);
  const row = async () => (await admin('GET', `/api/vehicle-inspections?date=${TODAY}`)).j?.find?.((x) => x.id === 'zt-p1-check');
  const ppe = (emp) => sql(`INSERT INTO ppe_inspections (inspect_date, employee_id, inspector_id, vehicle_id, vehicle_inspection_id)
      VALUES (${q(TODAY)}, ${q(emp)}, ${q(d)}, 'zt-veh-p1', 'zt-p1-check')`);
  const cleanupP1 = () => {
    const lock = sql(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_vi_lock_delete'`)[0]?.sql;
    sql(`DELETE FROM ppe_inspections WHERE vehicle_id = 'zt-veh-p1';
         DROP TRIGGER IF EXISTS trg_vi_lock_delete;
         DELETE FROM vehicle_inspections WHERE id = 'zt-p1-check';
         ${lock ? lock + ';' : ''}`);
  };
  try {
    if (SWITCHES_OFF) {
      const r0 = await row();
      check('switch off: the list has no ppe_done', !!r0 && !('ppe_done' in r0), r0);
      const r = await admin('POST', '/api/vehicle-inspections/zt-p1-check/approval', {});
      check('switch off: approval works without PPE', r.st === 200, r);
      return;
    }
    let r0 = await row();
    check('no PPE yet → ppe_done false', r0?.ppe_done === false, r0?.ppe_done);
    let r = await admin('POST', '/api/vehicle-inspections/zt-p1-check/approval', {});
    check('approval refused while the crew has no PPE (409)', r.st === 409 && /PPE/.test(r.j?.error ?? ''), r);
    ppe(d);
    r0 = await row();
    check('only the D-Man checked → still not done', r0?.ppe_done === false, r0?.ppe_done);
    r = await admin('POST', '/api/vehicle-inspections/zt-p1-check/approval', {});
    check('approval refused while a helper has no PPE (409)', r.st === 409, r);
    ppe(h);
    r0 = await row();
    check('the whole crew checked → ppe_done true', r0?.ppe_done === true, r0?.ppe_done);
    sql(`UPDATE vehicle_inspections SET created_by = 'staff1', updated_by = 'staff1' WHERE id = 'zt-p1-check'`);
    r = await admin('POST', '/api/vehicle-inspections/zt-p1-check/approval', {});
    check('approval works once the crew PPE is saved', r.st === 200 && r.j?.approved === true, r);
    const after = sql(`SELECT updated_by, approved_by FROM vehicle_inspections WHERE id = 'zt-p1-check'`)[0];
    check('approval keeps "บันทึกโดย" (updated_by stays the staff member, the admin is in approved_by)',
      after?.updated_by === 'staff1' && after?.approved_by === 'super1', after);
  } finally {
    cleanupP1();
  }
}

/** admin home → ข้อมูลเวลาร้านค้า: GET /api/admin/store-log (runs after the store and money tests) */
async function storeLogTests(admin, staff) {
  section('admin store log (ข้อมูลเวลาร้านค้า)');
  let r = await staff('GET', `/api/admin/store-log?from=${TODAY}&to=${TODAY}`);
  check('staff cannot open the admin store log (403)', r.st === 403, r);
  r = await admin('GET', '/api/admin/store-log?from=2026-11-x&to=2026-11-20');
  check('a bad date is refused (400)', r.st === 400, r);
  r = await admin('GET', '/api/admin/store-log?from=2026-11-20&to=2026-11-01');
  check('from after to is refused (400)', r.st === 400, r);
  r = await admin('GET', '/api/admin/store-log?from=2026-10-01&to=2026-11-20');
  check('more than 31 days is refused (400)', r.st === 400 && /31/.test(r.j?.error ?? ''), r);
  r = await admin('GET', `/api/admin/store-log?from=${TODAY}&to=${TODAY}`);
  const day = r.j?.days?.find((d) => d.plate === '70 1234');
  const trip = sql(`SELECT id FROM trip_activities WHERE activity_date = ${q(TODAY)} AND vehicle_id = (SELECT id FROM vehicles WHERE plate = '70 1234')`)[0];
  check("today's work day of 70 1234 is listed with its work times", r.st === 200 && r.j?.money === true && !!day && day.trip_id === trip?.id && !!day.work_started_at, r.j);
  const kept = created.storePhotos.filter((id) => sql(`SELECT 1 AS x FROM store_photos WHERE id = ${q(id)}`).length);
  check("that day's stores are all there, in arrival order", !!day && kept.every((id) => day.stores.some((s) => s.id === id))
    && day.stores.every((s, i, a) => !i || a[i - 1].taken_at <= s.taken_at), day?.stores?.map((s) => s.id));
  const st = day?.stores?.find((s) => s.equipment && Object.keys(s.equipment).length);
  check('a store carries its timer, type, cases and equipment photos', !!day && day.stores.every((s) => 'started_at' in s && 'store_type' in s && 'cases' in s && 'equipment' in s) && (!kept.length || !!st), st);
  const stamp = trip && sql(`SELECT handed_at FROM trip_money_handovers WHERE trip_activity_id = ${q(trip.id)}`)[0];
  check('the money stamp of that day is shown', !stamp || day?.money?.handed_at === stamp.handed_at, day?.money);
  const arr = trip && sql(`SELECT arrived_at FROM trip_branch_arrivals WHERE trip_activity_id = ${q(trip.id)}`)[0];
  check('the branch arrival of that day is shown', !!day && 'arrive' in day && (!arr || day.arrive?.arrived_at === arr.arrived_at) && r.j?.arrive === !SWITCHES_OFF, day?.arrive);
  if (trip && !created.trips.includes(trip.id)) sql(`DELETE FROM trip_branch_arrivals WHERE trip_activity_id = ${q(trip.id)}`);
  r = await admin('GET', '/api/admin/store-log?from=2000-01-01&to=2000-01-31');
  check('a range with no work → empty list', r.st === 200 && Array.isArray(r.j?.days) && r.j.days.length === 0, r);
}

/** ซ่อนพนักงาน (migration 0033): hidden stays in the master data (flag only), sign-in / work keep going */
/** โหมดพนักงาน: an admin account linked to an employee, on the staff page (header x-pretrip-mode: staff) = staff rules only */
async function staffModeTests() {
  section('staff mode (admin → หน้าพนักงาน)');
  sql(`INSERT INTO employees (id, name) VALUES ('ZT-SM1', 'ทดสอบ หัวหน้างาน');
       INSERT INTO users (id, display_name, employee_id, role, password_hash) VALUES ('zt-admin1', 'ทดสอบ หัวหน้างาน', 'ZT-SM1', 'admin', 'pbkdf2-sha256$1$zt$zt');`);
  const token = newSession('zt-admin1');
  const call = async (method, path, staffMode, cookieExtra = '') => {
    const r = await fetch(BASE + path, {
      method, redirect: 'manual',
      headers: { cookie: `__Host-pt_session=${token}${cookieExtra}`, origin: BASE, 'x-requested-with': 'pretrip', ...(staffMode ? { 'x-pretrip-mode': 'staff' } : {}) },
    });
    return { st: r.status, loc: r.headers.get('location'), j: (r.headers.get('content-type') ?? '').includes('json') ? await r.json().catch(() => null) : null };
  };
  let r = await call('GET', '/api/store-photos', false);
  check('an admin on the admin page cannot use staff routes (403)', r.st === 403, r);
  if (!STAFF_MODE_ON) {
    r = await call('GET', '/api/store-photos', true);
    check('switch off: the staff-mode header changes nothing (403)', r.st === 403, r);
    r = await call('GET', '/', false, '; pt_mode=staff');
    check('switch off: / still sends the admin to /admin/', r.st >= 300 && r.st < 400 && /\/admin\//.test(r.loc ?? ''), r);
    return;
  }
  r = await call('GET', '/api/store-photos', true);
  check('staff mode: staff rules include the personal-data consent (403)', r.st === 403 && /ยินยอม/.test(r.j?.error ?? ''), r);
  sql(`INSERT INTO user_consents (user_id, version) VALUES ('zt-admin1', '2026-11-17')`);
  r = await call('GET', '/api/store-photos', true);
  check('staff mode: staff routes work, as a staff account', r.st === 200 && 'rows' in (r.j ?? {}), r);
  r = await call('GET', `/api/admin/store-log?from=${TODAY}&to=${TODAY}`, true);
  check('staff mode: admin routes refuse from the staff page (403)', r.st === 403, r);
  r = await call('GET', `/api/admin/store-log?from=${TODAY}&to=${TODAY}`, false);
  check('the same account on the admin page is still admin', r.st === 200, r);
  r = await call('GET', '/', false);
  check('page: without "หน้าพนักงาน" / sends the admin to /admin/', r.st >= 300 && r.st < 400 && /\/admin\//.test(r.loc ?? ''), r);
  r = await call('GET', '/', false, '; pt_mode=staff');
  check('page: after "หน้าพนักงาน" the admin gets the staff page', r.st === 200, r);
  r = await call('GET', '/admin/', false, '; pt_mode=staff');
  check('page: /admin/ still opens for that admin', r.st === 200, r);
  sql(`UPDATE users SET employee_id = NULL WHERE id = 'zt-admin1'`);
  r = await call('GET', '/api/store-photos', true);
  check('an admin with no employee gets no staff mode (403)', r.st === 403, r);
  sql(`UPDATE users SET employee_id = 'ZT-SM1' WHERE id = 'zt-admin1'`);
}

async function hiddenEmployeeTests(staff) {
  section('hidden employee (employees.hidden)');
  sql(`UPDATE employees SET hidden = 1 WHERE id = 'EMP01'`);
  try {
    let r = await staff('GET', '/api/master');
    const e = r.j?.employees?.find((x) => x.id === 'EMP01');
    check('a hidden employee is still in the master data, marked hidden', r.st === 200 && e?.hidden === true, e);
    check('the others are not hidden', r.j?.employees?.filter((x) => x.id !== 'EMP01').every((x) => x.hidden === false), r.j?.employees?.map((x) => x.hidden));
    r = await staff('GET', '/api/me');
    check("the hidden employee's account keeps working", r.st === 200, r);
    const bad = (() => { try { sql(`UPDATE employees SET hidden = 2 WHERE id = 'EMP01'`); return 'updated'; } catch (err) { return `${err.message} ${err.stdout ?? ''} ${err.stderr ?? ''}`; } })();
    check('hidden takes only 0 / 1', /CHECK|constraint/i.test(bad), bad);
  } finally {
    sql(`UPDATE employees SET hidden = 0 WHERE id = 'EMP01'`);
  }
}

/** first passwords set by an admin: simple allowed (123456), always "must change at first sign-in" */
async function firstPasswordTests(admin) {
  section('first passwords (admin-set, e.g. 123456)');
  sql(`INSERT INTO employees (id, name, role, emp_code, active) VALUES ('ZT-EMP1', 'ทดสอบรหัสผ่าน', NULL, 'ZT9001', 1)`);
  let r = await admin('POST', '/api/users', { employee_id: 'ZT-EMP1', role: 'user', password: '12345' });
  check('a first password shorter than 6 is refused', r.st === 400, r);
  r = await admin('POST', '/api/users', { employee_id: 'ZT-EMP1', role: 'user', password: '123456' });
  check('admin can create an account with 123456', r.st === 201, r);
  const id = r.j?.id;
  const must = () => sql(`SELECT must_change_password m FROM users WHERE id = ${q(id)}`)[0]?.m;
  check('… and it must change the password at first sign-in', must() === 1, must());
  // sign in with 123456 → told to change it; the new one follows the full rules
  const lr = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: BASE, 'x-requested-with': 'pretrip' },
    body: JSON.stringify({ username: 'ZT9001', password: '123456' }),
  });
  const lj = await lr.json().catch(() => null);
  check('sign-in with 123456 works and asks for a new password', lr.status === 200 && lj?.user?.must_change_password === true, { st: lr.status, lj });
  const cookie = (lr.headers.get('set-cookie') ?? '').split(';')[0];
  const chg = async (cur, next) => {
    const x = await fetch(`${BASE}/api/auth/password`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json', origin: BASE, 'x-requested-with': 'pretrip' },
      body: JSON.stringify({ current_password: cur, new_password: next }),
    });
    return { st: x.status, j: await x.json().catch(() => null) };
  };
  r = await chg('', '123456');
  check('first sign-in: the same password again is refused', r.st === 400 && /ซ้ำ|เดาง่าย/.test(r.j?.error ?? ''), r);
  r = await chg('123456', 'ab12');
  check('a password people choose needs 6+ characters', r.st === 400 && /6/.test(r.j?.error ?? ''), r);
  r = await chg('123456', '654321');
  check('… and cannot be an easy one (654321)', r.st === 400 && /เดาง่าย/.test(r.j?.error ?? ''), r);
  r = await chg('', 'ZT9001');
  check('first sign-in: new password set WITHOUT typing the temporary one again', r.st === 200 && must() === 0, r);
  r = await chg('', 'Other-pass-55');
  check('after that, a change needs the current password', r.st === 400 && /ปัจจุบัน/.test(r.j?.error ?? ''), r);
  r = await chg('ZT9001', 'Zt-strong-77');
  check('… a proper one is accepted and the forced change ends', r.st === 200 && must() === 0, r);
  r = await admin('POST', `/api/users/${id}/reset-password`, { password: 'ZT9001' });
  check('admin hands out the employee code as first password → must change at first sign-in', r.st === 200 && must() === 1, r);
  r = await admin('POST', `/api/users/${id}/reset-password`, { password: '654321' });
  check('admin reset with a simple first password → must change again', r.st === 200 && must() === 1, r);
  r = await admin('POST', `/api/users/${id}/reset-password`, { password: 'Strong-Reset-88' });
  check('admin reset with a strong password → used as it is (no forced change)', r.st === 200 && must() === 0, r);
  sql(`INSERT INTO employees (id, name, role, emp_code, active) VALUES ('ZT-EMP2', 'ทดสอบรหัสผ่าน 2', NULL, 'ZT9002', 1)`);
  sql(`INSERT INTO employees (id, name, role, emp_code, active) VALUES ('ZT-EMP3', 'ทดสอบรหัสผ่าน 3', NULL, 'ZT9003', 1)`);
  r = await admin('POST', '/api/users', { employee_id: 'ZT-EMP3', role: 'user', password: '' });
  const lr3 = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: BASE, 'x-requested-with': 'pretrip' },
    body: JSON.stringify({ username: 'ZT9003', password: '123456' }),
  });
  const lj3 = await lr3.json().catch(() => null);
  check('no password given → the account starts with 123456 and must change it', r.st === 201 && lr3.status === 200 && lj3?.user?.must_change_password === true, { r, st: lr3.status, lj3 });
  r = await admin('POST', '/api/users', { employee_id: 'ZT-EMP2', role: 'user', password: 'Strong-First-77' });
  const id2 = r.j?.id;
  check('admin creates with a strong password → no forced change', r.st === 201 && sql(`SELECT must_change_password m FROM users WHERE id = ${q(id2)}`)[0]?.m === 0, r);
}

/* --------------------------------------------------------------- run --------------------------------------------------------------- */

/** Helper 3: a vehicle check takes D-Man + up to 3 helpers (migration 0042) */
async function helper3Tests() {
  section('Helper 3 (team of 4)');
  sql(`INSERT INTO vehicles (id, plate, type, active) VALUES ('zt-veh-h3', 'ZT-H3', 'ทดสอบ', 1), ('zt-veh-h3b', 'ZT-H3B', 'ทดสอบ', 1);
       INSERT INTO employees (id, name, role, active) VALUES ('ZT-H3A', 'ZT D-Man', 'D-Man', 1), ('ZT-H3B', 'ZT Helper B', 'Helper', 1),
         ('ZT-H3C', 'ZT Helper C', 'Helper', 1), ('ZT-H3D', 'ZT Helper D', 'Helper', 1), ('ZT-H3E', 'ZT Helper E', 'Helper', 1);
       INSERT INTO users (id, display_name, role, employee_id, password_hash) VALUES
         ('zt-h3a', 'ZT D-Man', 'user', 'ZT-H3A', 'pbkdf2-sha256$1$zt$zt'), ('zt-h3e', 'ZT Helper E', 'user', 'ZT-H3E', 'pbkdf2-sha256$1$zt$zt');
       INSERT INTO user_consents (user_id, version) VALUES ('zt-h3a', '2026-11-17'), ('zt-h3e', '2026-11-17');`);
  // staff save vehicle checks (admins cannot): the D-Man of ZT-H3, and a second team's D-Man
  const admin = api(newSession('zt-h3a'));
  const other = api(newSession('zt-h3e'));  const body = (extra = {}) => ({ dman: 'ZT-H3A', h1: 'ZT-H3B', h2: 'ZT-H3C', h3: 'ZT-H3D', plate: 'ZT-H3', mileage: '5000', note: '',
    results: allPass(), photos: {}, defects: {}, ...extra });
  let r = await admin('POST', '/api/vehicle-inspections', body({ h3: 'ZT-H3A' }));
  check('Helper 3 cannot be the D-Man (400)', r.st === 400 && /คนละคน/.test(r.j?.error), r);
  r = await admin('POST', '/api/vehicle-inspections', body());
  check('a check saves with 3 helpers', r.st === 200, r);
  const row = sql(`SELECT id, helper1_id h1, helper2_id h2, helper3_id h3 FROM vehicle_inspections WHERE vehicle_id = 'zt-veh-h3' AND inspect_date = ${q(TODAY)}`)[0];
  check('… Helper 3 is stored', row?.h3 === 'ZT-H3D', row);
  r = await admin('GET', `/api/vehicle-inspections?date=${TODAY}`);
  check('… and comes back in the list', r.j?.find?.((x) => x.id === row?.id)?.helper3_id === 'ZT-H3D', r.st);
  // only Helper 3 picked: moved up to Helper 1
  r = await admin('POST', '/api/vehicle-inspections', body({ id: row?.id, h1: '', h2: '', h3: 'ZT-H3E' }));
  const moved = sql(`SELECT helper1_id h1, helper2_id h2, helper3_id h3 FROM vehicle_inspections WHERE id = ${q(row?.id)}`)[0];
  check('a lone Helper 3 is saved as Helper 1', r.st === 200 && moved?.h1 === 'ZT-H3E' && moved?.h2 === null && moved?.h3 === null, { r, moved });
  r = await admin('POST', '/api/vehicle-inspections', body({ id: row?.id }));
  // Helper 3 is busy for the day in another vehicle's team
  r = await other('POST', '/api/vehicle-inspections', body({ plate: 'ZT-H3B', dman: 'ZT-H3E', h1: 'ZT-H3D', h2: '', h3: '' }));
  check("Helper 3 of one vehicle cannot join a second team that day (409)", r.st === 409 && /อยู่ในทีมรถ ZT-H3 วันนี้แล้ว/.test(r.j?.error), r);
  // the database rules
  let e = dbErr(`UPDATE vehicle_inspections SET helper2_id = NULL WHERE id = ${q(row?.id)}`);
  check('the database refuses Helper 3 without Helper 2', /CHECK constraint/i.test(e), e);
  e = dbErr(`UPDATE vehicle_inspections SET helper3_id = 'ZT-H3B' WHERE id = ${q(row?.id)}`);
  check('the database refuses Helper 3 = Helper 1', /CHECK constraint/i.test(e), e);
  sql(`INSERT INTO branches (code, name, sort_order) VALUES ('ZTH3', 'ZT สาขา H3', 999)`);
  e = dbErr(`UPDATE employees SET branch_id = (SELECT id FROM branches WHERE code = 'ZTH3') WHERE id = 'ZT-H3E';
             UPDATE vehicle_inspections SET helper3_id = 'ZT-H3E' WHERE id = ${q(row?.id)}`);
  check('the database refuses a Helper 3 of another branch (BRANCH_MISMATCH)', e.includes('BRANCH_MISMATCH'), e);
  sql(`UPDATE employees SET branch_id = NULL WHERE id = 'ZT-H3E'`);
  // approved: Helper 3 is locked like the rest of the team
  sql(`UPDATE vehicle_inspections SET approved_at = ${q(new Date().toISOString())}, approved_by = 'super1' WHERE id = ${q(row?.id)}`);
  e = dbErr(`UPDATE vehicle_inspections SET helper3_id = 'ZT-H3E' WHERE id = ${q(row?.id)}`);
  check('an approved check locks Helper 3 (LOCKED)', e.includes('LOCKED'), e);
  // remove the approved test check: lift the delete locks for this one statement, then put them back as they were
  const locks = sql(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger'
                      AND name IN ('trg_vi_lock_delete', 'trg_vir_lock_delete', 'trg_vip_lock_delete')`);
  sql(`${locks.map((l) => `DROP TRIGGER ${l.name};`).join(' ')}
       DELETE FROM vehicle_inspections WHERE id = ${q(row?.id)};
       ${locks.map((l) => l.sql + ';').join('\n')}`);
  check('… delete locks are back after the test', sql(`SELECT count(*) n FROM sqlite_master WHERE type = 'trigger'
    AND name IN ('trg_vi_lock_delete', 'trg_vir_lock_delete', 'trg_vip_lock_delete')`)[0].n === 3);
}

/** shipment rounds (migration 0043): เลข Shipment on the vehicle check, a 2nd round = a whole new work round */
async function shipmentTests(admin) {
  section('shipment rounds (2 rounds a day)');
  sql(`INSERT INTO vehicles (id, plate, type, active) VALUES ('zt-veh-s1', 'ZT-S1', 'ทดสอบ', 1), ('zt-veh-s2', 'ZT-S2', 'ทดสอบ', 1);
       INSERT INTO employees (id, name, role, active) VALUES ('ZT-S1A', 'ZT Ship D-Man', 'D-Man', 1), ('ZT-S2A', 'ZT Ship D-Man 2', 'D-Man', 1);
       INSERT INTO users (id, display_name, role, employee_id, password_hash) VALUES
         ('zt-s1a', 'ZT Ship D-Man', 'user', 'ZT-S1A', 'pbkdf2-sha256$1$zt$zt'), ('zt-s2a', 'ZT Ship D-Man 2', 'user', 'ZT-S2A', 'pbkdf2-sha256$1$zt$zt');
       INSERT INTO user_consents (user_id, version) VALUES ('zt-s1a', '2026-11-17'), ('zt-s2a', '2026-11-17');`);
  const s1 = api(newSession('zt-s1a')), s2 = api(newSession('zt-s2a'));
  const no1 = newShipment(), no2 = newShipment();
  const body = (extra = {}) => ({ dman: 'ZT-S1A', h1: '', h2: '', h3: '', plate: 'ZT-S1', mileage: '1000', note: '',
    results: allPass(), photos: {}, defects: {}, ...extra });
  let r = await s1('POST', '/api/vehicle-inspections', body({ shipment: '' }));
  check('a check without เลข Shipment is refused (400)', r.st === 400 && /Shipment/.test(r.j?.error ?? ''), r);
  r = await s1('POST', '/api/vehicle-inspections', body({ shipment: '12A45' }));
  check('เลข Shipment with a letter is refused (400)', r.st === 400 && /ตัวเลข/.test(r.j?.error ?? ''), r);
  r = await s1('POST', '/api/vehicle-inspections', body({ shipment: no1 }));
  check('a check saves with its เลข Shipment (round 1)', r.st === 200, r);
  const checkId = r.j?.id;
  r = await s2('POST', '/api/vehicle-inspections', body({ dman: 'ZT-S2A', plate: 'ZT-S2', shipment: no1 }));
  check('the same เลข Shipment on another vehicle is refused (409)', r.st === 409 && r.j?.error?.includes(no1), r);
  r = await s1('POST', '/api/vehicle-inspections', body({ id: checkId, shipment: no2 }));
  check('sending the check again changes round 1\'s number (no new round)', r.st === 200
    && sql(`SELECT group_concat(shipment_no) s FROM shipments WHERE vehicle_inspection_id = ${q(checkId)}`)[0]?.s === no2, r);
  const no3 = newShipment();
  r = await s1('POST', '/api/shipments', { plate: 'ZT-S1', shipment: no3 });
  check('round 2 cannot be added before round 1 has started (409)', r.st === 409, r);

  // round 1: start, a store, end
  r = await s1('POST', '/api/trip-activities/start', { plate: 'ZT-S1' });
  const t1 = r.j?.id;
  check('round 1 starts and carries its shipment', r.st === 200 && r.j?.round_no === 1
    && sql(`SELECT s.shipment_no n FROM trip_activities t JOIN shipments s ON s.id = t.shipment_id WHERE t.id = ${q(t1)}`)[0]?.n === no2, r);
  r = await s1('POST', '/api/trip-activities/start', { plate: 'ZT-S1' });
  check('starting again while round 1 runs is refused (409)', r.st === 409, r);
  r = await s1('POST', '/api/shipments', { plate: 'ZT-S1', shipment: no3 });
  check('round 2 cannot be added while round 1 runs (409)', r.st === 409 && /จบงานรอบที่ 1/.test(r.j?.error ?? ''), r);
  const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
  const addStore = async (s) => {
    const res = await fetch(`${BASE}/api/store-photos`, { method: 'POST', body: jpg, headers: { 'content-type': 'image/jpeg', origin: BASE, 'x-requested-with': 'pretrip', cookie: `__Host-pt_session=${s}` } });
    return { st: res.status, j: await res.json().catch(() => null) };
  };
  const s1Token = newSession('zt-s1a');
  let store1 = null;
  if (!SWITCHES_OFF) {
    r = await addStore(s1Token);
    store1 = r.j?.id;
    if (store1) created.storePhotos.push(store1);
    check('a store in round 1 belongs to round 1', r.st === 201
      && sql(`SELECT trip_activity_id t FROM store_photos WHERE id = ${q(store1)}`)[0]?.t === t1, r);
  }
  giveMileage(t1);
  r = await s1('POST', `/api/trip-activities/${t1}/end`, {});
  check('round 1 ends', r.st === 200, r);
  r = await s1('POST', '/api/trip-activities/start', { plate: 'ZT-S1' });
  check('round 2 cannot start without its เลข Shipment (409)', r.st === 409 && /Shipment/.test(r.j?.error ?? ''), r);
  r = await s1('POST', '/api/shipments', { plate: 'ZT-S1', shipment: no2 });
  check('round 2 cannot reuse a used เลข Shipment (409)', r.st === 409, r);
  r = await s1('POST', '/api/shipments', { plate: 'ZT-S1', shipment: 'abc' });
  check('round 2 เลข Shipment must be digits (400)', r.st === 400, r);
  r = await s2('POST', '/api/shipments', { plate: 'ZT-S1', shipment: no3 });
  check("another team cannot add a round to this vehicle (403)", r.st === 403, r);
  r = await s1('POST', '/api/shipments', { plate: 'ZT-S1', shipment: no3 });
  check('round 2 is added after round 1 ended', r.st === 201 && r.j?.round_no === 2, r);
  r = await s1('POST', '/api/shipments', { plate: 'ZT-S1', shipment: newShipment() });
  check('round 3 cannot be added before round 2 starts (409)', r.st === 409, r);

  // round 2: a new work record with its own stores
  r = await s1('POST', '/api/trip-activities/start', { plate: 'ZT-S1' });
  const t2 = r.j?.id;
  check('round 2 starts as a new work record', r.st === 200 && r.j?.round_no === 2 && t2 && t2 !== t1, r);
  if (!SWITCHES_OFF) {
    r = await s1('GET', '/api/store-photos');
    check("the store page shows round 2 (its shipment, none of round 1's stores)", r.st === 200 && r.j?.work?.round_no === 2
      && r.j?.work?.shipment_no === no3 && !(r.j?.rows ?? []).some((x) => x.id === store1), r.j?.work);
    r = await addStore(s1Token);
    if (r.j?.id) created.storePhotos.push(r.j.id);
    check('a store in round 2 belongs to round 2', r.st === 201 && sql(`SELECT trip_activity_id t FROM store_photos WHERE id = ${q(r.j?.id)}`)[0]?.t === t2, r);
    // round 1's store is locked now (its round ended)
    r = await s1('PATCH', `/api/store-photos/${store1}`, { store_type: null, cases: 3 });
    check("round 1's store cannot change once round 1 ended (409)", r.st === 409, r);
    r = await s1('GET', `/api/trip-activities/${t2}/return-mileage`);
    check("round 2's start mileage = round 1's return mileage", r.st === 200 && r.j?.start_mileage === 9999999, r.j);
  }
  // lists
  r = await s1('GET', `/api/vehicle-inspections?date=${TODAY}`);
  const row = r.j?.find?.((x) => x.id === checkId);
  check('the vehicle check lists both rounds with their numbers', row?.shipments?.length === 2 && row.shipments[0].no === no2
    && row.shipments[1].no === no3 && !!row.shipments[0].ended && !row.shipments[1].ended, row?.shipments);
  r = await admin('GET', `/api/trip-activities?date=${TODAY}`);
  const mine = (r.j ?? []).filter((x) => x.plate === 'ZT-S1');
  check('work records: one per round, with round and shipment', mine.length === 2 && mine.some((x) => x.round_no === 2 && x.shipment_no === no3), mine);
  if (!SWITCHES_OFF) {
    r = await admin('GET', `/api/admin/store-log?from=${TODAY}&to=${TODAY}`);
    const days = (r.j?.days ?? []).filter((d) => d.plate === 'ZT-S1');
    check('home table: one row per shipment', days.length === 2 && days[0].shipment_no === no2 && days[1].shipment_no === no3
      && days[0].stores.length === 1 && days[1].stores.length === 1, days.map((d) => ({ s: d.shipment_no, r: d.round_no, n: d.stores.length })));
  }
  // database rules
  let e = dbErr(`INSERT INTO shipments (ship_date, vehicle_id, vehicle_inspection_id, round_no, shipment_no) VALUES (${q(TODAY)}, 'zt-veh-s1', ${q(checkId)}, 3, '12x')`);
  check('the database refuses a เลข Shipment that is not digits', /CHECK constraint/i.test(e), e);
  e = dbErr(`INSERT INTO shipments (ship_date, vehicle_id, vehicle_inspection_id, round_no, shipment_no) VALUES (${q(TODAY)}, 'zt-veh-s1', ${q(checkId)}, 5, ${q(newShipment())})`);
  check('the database refuses a round without the round before it', e.includes('SHIPMENT_ROUND'), e);
  e = dbErr(`INSERT INTO trip_activities (activity_date, vehicle_id, dman_id, work_started_at, round_no) VALUES (${q(TODAY)}, 'zt-veh-s1', 'ZT-S1A', ${q(new Date().toISOString())}, 2)`);
  check('the database refuses a 2nd work record for the same round', /UNIQUE/i.test(e), e);
}

async function vehicleTests(admin) {
  section('vehicle delete rules');
  let r = await admin('PUT', '/api/vehicles', { plate: 'ZT-V1', type: 'ทดสอบ', active: true });
  const vid = r.j?.id;
  check('test vehicle created', r.st === 201 && !!vid, r);
  r = await admin('DELETE', `/api/vehicles/${vid}`);
  check('a vehicle with no history is really deleted', r.st === 200 && r.j?.deactivated !== true, r);

  // a vehicle with a past vehicle check (written straight to the database: the API takes today only)
  sql(`INSERT INTO vehicles (id, plate, type, active) VALUES ('zt-veh-past', 'ZT-V2', '', 1);
       INSERT INTO vehicle_inspections (id, inspect_date, inspect_time, vehicle_id, mileage, dman_id)
       VALUES ('zt-check-past', ${q(PAST)}, '08:00', 'zt-veh-past', 1000, 'EMP03');`);
  r = await admin('DELETE', '/api/vehicles/zt-veh-past');
  check('a vehicle with history = switched off, history kept', r.st === 200 && r.j?.deactivated === true, r);
}

/**
 * สาขา (migration 0041): admin สาขา and staff see / change only their branch; admin กลาง sees all;
 * the database keeps a team in one branch and history in the branch where it happened.
 * Branch 1 = หาดใหญ่, 2 = พุนพิน (seeded by the migration).
 */
async function branchTests(central) {
  section('branches (สาขา): who sees what, one branch per team, history stays');
  sql(`INSERT INTO employees (id, name, role, active, branch_id) VALUES
         ('ZT-B1A', 'ZT สาขา1 แอดมิน', 'D-Man', 1, 1), ('ZT-B1B', 'ZT สาขา1 พนักงาน', 'D-Man', 1, 1),
         ('ZT-B2A', 'ZT สาขา2 พนักงาน', 'D-Man', 1, 2), ('ZT-B0', 'ZT ไม่มีสาขา', 'D-Man', 1, NULL);
       INSERT INTO vehicles (id, plate, type, active, branch_id) VALUES
         ('zt-veh-b1', 'ZT-B1', 'ทดสอบ', 1, 1), ('zt-veh-b2', 'ZT-B2', 'ทดสอบ', 1, 2), ('zt-veh-b3', 'ZT-B3', 'ทดสอบ', 1, NULL);
       INSERT INTO users (id, display_name, role, employee_id, active, password_hash, branch_id) VALUES
         ('zt-badm1', 'ZT admin สาขา1', 'admin', 'ZT-B1A', 1, 'pbkdf2-sha256$1$x$x', 1),
         ('zt-bstaff1', 'ZT staff สาขา1', 'user', 'ZT-B1B', 1, 'pbkdf2-sha256$1$x$x', NULL),
         ('zt-bstaff2', 'ZT staff สาขา2', 'user', 'ZT-B2A', 1, 'pbkdf2-sha256$1$x$x', NULL);
       INSERT INTO user_consents (user_id, version) VALUES ('zt-bstaff1', '2026-11-17'), ('zt-bstaff2', '2026-11-17');`);
  const badm = api(newSession('zt-badm1'));
  const s1 = api(newSession('zt-bstaff1'));
  const s2 = api(newSession('zt-bstaff2'));

  // ---- database rules
  let e = dbErr(`INSERT INTO vehicle_inspections (id, inspect_date, vehicle_id, mileage, dman_id) VALUES ('zt-b-x', ${q(PAST)}, 'zt-veh-b1', 1, 'ZT-B2A')`);
  check('db: a crew member of another branch is refused (BRANCH_MISMATCH)', e.includes('BRANCH_MISMATCH'), e);
  e = dbErr(`INSERT INTO vehicle_inspections (id, inspect_date, vehicle_id, mileage, dman_id) VALUES ('zt-b-x', ${q(PAST)}, 'zt-veh-b1', 1, 'ZT-B0')`);
  check('db: a crew member with no branch on a branch vehicle is refused too', e.includes('BRANCH_MISMATCH'), e);
  sql(`INSERT INTO vehicle_inspections (id, inspect_date, inspect_time, vehicle_id, mileage, dman_id) VALUES ('zt-b-c1', ${q(TODAY)}, '08:00', 'zt-veh-b1', 1, 'ZT-B1B');
       INSERT INTO vehicle_inspections (id, inspect_date, inspect_time, vehicle_id, mileage, dman_id) VALUES ('zt-b-c2', ${q(TODAY)}, '08:00', 'zt-veh-b2', 1, 'ZT-B2A');`);
  created.checks.push('zt-b-c1', 'zt-b-c2');
  let row = sql(`SELECT (SELECT branch_id FROM vehicle_inspections WHERE id = 'zt-b-c1') a, (SELECT branch_id FROM vehicle_inspections WHERE id = 'zt-b-c2') b`)[0];
  check('db: a check saved without a branch takes the vehicle\'s (safety net)', row.a === 1 && row.b === 2, row);
  e = dbErr(`UPDATE vehicle_inspections SET branch_id = 2 WHERE id = 'zt-b-c1'`);
  check('db: a saved check keeps its branch (BRANCH_FIXED)', e.includes('BRANCH_FIXED'), e);
  e = dbErr(`INSERT INTO ppe_inspections (inspect_date, employee_id, inspector_id, vehicle_id) VALUES (${q(PAST)}, 'ZT-B2A', 'ZT-B2A', 'zt-veh-b1')`);
  check('db: PPE of another branch\'s vehicle is refused', e.includes('BRANCH_MISMATCH'), e);
  e = dbErr(`INSERT INTO trip_activities (activity_date, vehicle_id, dman_id, work_started_at) VALUES (${q(PAST)}, 'zt-veh-b2', 'ZT-B1B', ${q(new Date().toISOString())})`);
  check('db: a work day with a D-Man of another branch is refused', e.includes('BRANCH_MISMATCH'), e);
  // first branch: rows saved with no branch follow the vehicle once; a later move leaves them
  sql(`INSERT INTO vehicle_inspections (id, inspect_date, inspect_time, vehicle_id, mileage, dman_id) VALUES ('zt-b-c3', ${q(PAST)}, '08:00', 'zt-veh-b3', 1, 'ZT-B0')`);
  created.checks.push('zt-b-c3');
  const before = sql(`SELECT branch_id, updated_at FROM vehicle_inspections WHERE id = 'zt-b-c3'`)[0];
  sql(`UPDATE vehicles SET branch_id = 3 WHERE id = 'zt-veh-b3'`);
  const after = sql(`SELECT branch_id, updated_at FROM vehicle_inspections WHERE id = 'zt-b-c3'`)[0];
  check('db: first branch of a vehicle takes its unassigned history along (updated_at untouched)',
    before.branch_id === null && after.branch_id === 3 && after.updated_at === before.updated_at, { before, after });
  sql(`UPDATE vehicles SET branch_id = 4 WHERE id = 'zt-veh-b3'`);
  row = sql(`SELECT branch_id FROM vehicle_inspections WHERE id = 'zt-b-c3'`)[0];
  check('db: moving the vehicle later leaves its history in the old branch', row.branch_id === 3, row);

  // ---- lists
  let r = await badm('GET', '/api/master');
  const empIds = (r.j?.employees ?? []).map((x) => x.id);
  const plates = (r.j?.vehicles ?? []).map((x) => x.plate);
  check('admin สาขา: master has only their branch (employees, vehicles, branch list)',
    r.st === 200 && empIds.includes('ZT-B1B') && !empIds.includes('ZT-B2A') && !empIds.includes('EMP01')
    && plates.includes('ZT-B1') && !plates.includes('ZT-B2') && !plates.includes('70 1234')
    && r.j.branches.length === 1 && r.j.branches[0].id === 1 && r.j.my_branch === 1, { st: r.st, empIds, plates, b: r.j?.branches });
  r = await central('GET', '/api/master');
  check('admin กลาง: master has every branch', r.st === 200 && r.j.branches.length >= 19 && r.j.my_branch === null
    && ['ZT-B1', 'ZT-B2', '70 1234'].every((p) => r.j.vehicles.some((v) => v.plate === p)), { st: r.st, n: r.j?.branches?.length });
  r = await s2('GET', '/api/master');
  check('staff: master has only their branch', r.st === 200 && r.j.vehicles.every((v) => v.branch_id === 2) && r.j.vehicles.some((v) => v.plate === 'ZT-B2'),
    r.j?.vehicles?.map((v) => v.plate));

  r = await badm('GET', `/api/vehicle-inspections?date=${TODAY}`);
  let ids = (r.j ?? []).map((x) => x.id);
  check('admin สาขา: vehicle checks of their branch only', r.st === 200 && ids.includes('zt-b-c1') && !ids.includes('zt-b-c2') && !ids.includes('zt-other-team'), ids);
  r = await central('GET', `/api/vehicle-inspections?date=${TODAY}`);
  ids = (r.j ?? []).map((x) => x.id);
  check('admin กลาง: vehicle checks of every branch', ids.includes('zt-b-c1') && ids.includes('zt-b-c2') && ids.includes('zt-other-team'), ids);
  r = await s2('GET', `/api/vehicle-inspections?date=${TODAY}`);
  ids = (r.j ?? []).map((x) => x.id);
  check('staff: vehicle checks of their branch only', r.st === 200 && ids.includes('zt-b-c2') && !ids.includes('zt-b-c1'), ids);
  r = await api(newSession('staff1'))('GET', `/api/vehicle-inspections?date=${TODAY}`);
  ids = (r.j ?? []).map((x) => x.id);
  check('staff with no branch yet: only checks with no branch (as before)', r.st === 200 && !ids.includes('zt-b-c1') && !ids.includes('zt-b-c2') && ids.includes('zt-other-team'), ids);

  sql(`INSERT INTO ppe_inspections (id, inspect_date, employee_id, inspector_id, vehicle_id, branch_id) VALUES ('zt-b-p2', ${q(TODAY)}, 'ZT-B2A', 'ZT-B2A', 'zt-veh-b2', 2);
       INSERT INTO trip_activities (id, activity_date, vehicle_id, dman_id, work_started_at, branch_id) VALUES ('zt-b-t2', ${q(TODAY)}, 'zt-veh-b2', 'ZT-B2A', ${q(new Date().toISOString())}, 2);`);
  r = await badm('GET', `/api/ppe-inspections?date=${TODAY}`);
  const ppeA = (r.j ?? []).map((x) => x.id);
  r = await s2('GET', `/api/ppe-inspections?date=${TODAY}`);
  check('PPE list: other branch hidden from admin สาขา, shown to its own staff', !ppeA.includes('zt-b-p2') && (r.j ?? []).some((x) => x.id === 'zt-b-p2'), ppeA);
  r = await badm('GET', `/api/trip-activities?date=${TODAY}`);
  const tripA = (r.j ?? []).map((x) => x.id);
  r = await central('GET', `/api/trip-activities?date=${TODAY}`);
  check('work-day list: other branch hidden from admin สาขา, shown to admin กลาง', r.st === 200 && !tripA.includes('zt-b-t2') && r.j.some((x) => x.id === 'zt-b-t2'), tripA);
  r = await badm('GET', `/api/admin/store-log?from=${TODAY}&to=${TODAY}`);
  check('store log: admin สาขา gets no other branch\'s day', r.st === 200 && !(r.j?.days ?? []).some((d) => d.plate === 'ZT-B2'), r.j?.days?.map((d) => d.plate));

  // ---- single records of another branch = not found
  r = await badm('POST', '/api/vehicle-inspections/zt-b-c2/rejection', { reason: 'ทดสอบ' });
  check('admin สาขา cannot reject another branch\'s check (404)', r.st === 404, r);
  r = await badm('POST', '/api/vehicle-inspections/zt-b-c2/approval');
  check('admin สาขา cannot approve another branch\'s check (404)', r.st === 404, r);
  r = await badm('POST', '/api/vehicle-inspections/zt-b-c1/rejection', { reason: 'ทดสอบ' });
  const r2 = await badm('DELETE', '/api/vehicle-inspections/zt-b-c1/rejection');
  check('… but can reject / undo their own branch\'s check', r.st === 200 && r2.st === 200, { r, r2 });
  r = await badm('POST', '/api/admin/trip-activities/zt-b-t2/end');
  check('admin สาขา cannot end another branch\'s work day (404)', SWITCHES_OFF || r.st === 404, r);
  r = await s1('DELETE', '/api/ppe-inspections/zt-b-p2');
  check('staff cannot delete another branch\'s PPE (404)', r.st === 404, r);
  r = await s1('DELETE', '/api/vehicle-inspections/zt-b-c2');
  check('staff cannot delete another branch\'s check (404)', r.st === 404, r);

  // ---- staff save
  r = await s2('POST', '/api/vehicle-inspections', { dman: 'ZT-B2A', h1: '', h2: '', plate: 'ZT-B1', mileage: '5000', note: '', results: allPass(), photos: {}, defects: {} });
  check('staff cannot check a vehicle of another branch (names its branch)', r.st === 400 && /สาขาหาดใหญ่/.test(r.j?.error), r);

  // ---- settings: vehicles / employees
  r = await badm('PUT', '/api/vehicles', { plate: 'ZT-B1N', type: 'ทดสอบ' });
  row = sql(`SELECT branch_id FROM vehicles WHERE plate = 'ZT-B1N'`)[0];
  check('admin สาขา: a new vehicle lands in their branch', r.st === 201 && row?.branch_id === 1, { r, row });
  r = await badm('PUT', '/api/vehicles', { plate: 'ZT-B1M', type: 'ทดสอบ', branch_id: 2 });
  check('admin สาขา cannot put a vehicle in another branch (403)', r.st === 403, r);
  r = await badm('PUT', '/api/vehicles', { id: 'zt-veh-b2', plate: 'ZT-B2', type: 'แก้' });
  check('admin สาขา cannot edit another branch\'s vehicle (404)', r.st === 404, r);
  r = await badm('PUT', '/api/vehicles', { plate: 'ZT-B2', type: 'ทดสอบ' });
  check('a plate of another branch is refused, naming that branch', r.st === 409 && /สาขาพุนพิน/.test(r.j?.error), r);
  r = await badm('DELETE', '/api/vehicles/zt-veh-b2');
  check('admin สาขา cannot delete another branch\'s vehicle (404)', r.st === 404, r);
  r = await badm('PUT', '/api/employees/ZT-B2A', { name: 'แก้', role: 'D-Man' });
  check('admin สาขา cannot edit another branch\'s employee (404)', r.st === 404, r);
  r = await badm('PUT', '/api/employees/ZT-B1C', { name: 'ZT ใหม่สาขา1', role: 'Helper' });
  row = sql(`SELECT branch_id FROM employees WHERE id = 'ZT-B1C'`)[0];
  check('admin สาขา: a new employee lands in their branch', r.st === 200 && row?.branch_id === 1, { r, row });
  r = await central('PUT', '/api/employees/ZT-B0', { name: 'ZT ไม่มีสาขา', role: 'D-Man', branch_id: 2 });
  row = sql(`SELECT branch_id FROM employees WHERE id = 'ZT-B0'`)[0];
  check('admin กลาง moves an employee to a branch', r.st === 200 && row?.branch_id === 2, { r, row });
  r = await central('PUT', '/api/vehicles', { id: 'zt-veh-b1', plate: 'ZT-B1', type: 'ทดสอบ', branch_id: 999 });
  check('admin กลาง: an unknown branch is refused', r.st === 400, r);

  // ---- accounts
  r = await badm('GET', '/api/users');
  const uids = (r.j ?? []).map((x) => x.id);
  check('admin สาขา: account list of their branch only', r.st === 200 && uids.includes('zt-bstaff1') && uids.includes('zt-badm1')
    && !uids.includes('zt-bstaff2') && !uids.includes('super1') && !uids.includes('staff1'), uids);
  r = await badm('PUT', '/api/users/zt-bstaff2', { display_name: 'แก้' });
  check('admin สาขา cannot change another branch\'s account (404)', r.st === 404, r);
  r = await badm('POST', '/api/users/super1/reset-password', { password: '123456' });
  check('admin สาขา cannot reset an admin กลาง password (404)', r.st === 404, r);
  r = await badm('PUT', '/api/users/zt-bstaff1', { role: 'admin', branch_id: 2 });
  check('admin สาขา cannot make an admin of another branch (403)', r.st === 403, r);
  r = await badm('PUT', '/api/users/zt-badm1', { branch_id: null });
  row = sql(`SELECT branch_id FROM users WHERE id = 'zt-badm1'`)[0];
  check('admin สาขา cannot make themselves admin กลาง (403, still their branch)', r.st === 403 && row.branch_id === 1, { r, row });
  r = await central('PUT', '/api/users/zt-bstaff1', { role: 'admin' });
  row = sql(`SELECT role, branch_id FROM users WHERE id = 'zt-bstaff1'`)[0];
  check('staff made admin by admin กลาง manages their employee\'s branch', r.st === 200 && row.role === 'admin' && row.branch_id === 1, { r, row });
  r = await central('PUT', '/api/users/zt-bstaff1', { role: 'user' });
  row = sql(`SELECT role, branch_id FROM users WHERE id = 'zt-bstaff1'`)[0];
  check('… and back to staff: no admin branch left', r.st === 200 && row.role === 'user' && row.branch_id === null, { r, row });
  r = await central('PUT', '/api/users/super1', { branch_id: 1 });
  check('the last admin กลาง cannot tie themselves to a branch', r.st === 400, r);

  // ---- import
  r = await badm('POST', '/api/import/vehicles', { rows: [{ line: 2, plate: 'ZT-B2', type: 'x' }, { line: 3, plate: 'ZT-B1', type: 'แก้' }], commit: false });
  check('import (admin สาขา): another branch\'s plate is an error, their own is fine',
    r.st === 200 && r.j.rows[0].errors.some((x) => /สาขาอื่น/.test(x)) && !r.j.rows[1].errors.length, r.j?.rows);
  r = await badm('POST', '/api/import/employees', { rows: [{ line: 2, code: 'ZTB2X', name: 'x' }], commit: false });
  check('import (admin สาขา) lands in their branch', r.st === 200 && r.j.branch_id === 1, r.j);

  // ---- import: a "สาขา" column per row (name, "สาขา…" or code); empty = keep / the page's branch
  r = await badm('POST', '/api/import/employees', { rows: [{ line: 2, code: 'ZTIMPX', name: 'x', branch: 'พุนพิน' }, { line: 3, code: 'ZTIMPY', name: 'y', branch: 'B01' }], commit: false });
  check('import (admin สาขา): a row naming another branch is an error, their own code is fine',
    r.st === 200 && r.j.rows[0].errors.some((x) => /เฉพาะสาขาของคุณ/.test(x)) && !r.j.rows[1].errors.length && r.j.rows[1].branch === 'หาดใหญ่', r.j?.rows);
  const impRows = [
    { line: 2, code: 'ZTIMP1', name: 'ZT นำเข้า1', branch: 'B02', account: 'ไม่' },
    { line: 3, code: 'ZTIMP2', name: 'ZT นำเข้า2', branch: '', account: 'ไม่' },
    { line: 4, code: 'ZTIMP3', name: 'ZT นำเข้า3', branch: 'ไม่มีสาขานี้', account: 'ไม่' },
  ];
  r = await central('POST', '/api/import/employees', { rows: impRows, commit: false, branch_id: 3 });
  check('import (admin กลาง): branch by code, empty = the page\'s branch, an unknown branch is an error',
    r.st === 200 && r.j.rows[0].branch === 'พุนพิน' && r.j.rows[1].branch === 'ชุมพร' && r.j.rows[2].errors.some((x) => /ไม่มีในระบบ/.test(x)), r.j?.rows);
  r = await central('POST', '/api/import/employees', { rows: impRows.slice(0, 2), commit: true, branch_id: 3 });
  row = sql(`SELECT (SELECT branch_id FROM employees WHERE emp_code = 'ZTIMP1') a, (SELECT branch_id FROM employees WHERE emp_code = 'ZTIMP2') b`)[0];
  check('import (admin กลาง) commit: each row lands in its branch', r.st === 200 && row.a === 2 && row.b === 3, { r: r.j, row });
  r = await central('POST', '/api/import/employees', { rows: [{ line: 2, code: 'ZTIMP1', name: '', branch: '', account: 'ไม่' }], commit: false, branch_id: 5 });
  check('import: an existing employee with an empty สาขา cell stays where it is', r.st === 200 && r.j.rows[0].employee === 'same' && r.j.rows[0].branch === 'พุนพิน', r.j?.rows);
  r = await central('POST', '/api/import/employees', { rows: [{ line: 2, code: 'ZTIMP1', name: '', branch: 'สาขาหาดใหญ่', account: 'ไม่' }], commit: true });
  row = sql(`SELECT branch_id FROM employees WHERE emp_code = 'ZTIMP1'`)[0];
  check('import (admin กลาง): naming another branch moves the employee', r.st === 200 && r.j.rows[0].changes.some((x) => /พุนพิน → หาดใหญ่/.test(x)) && row.branch_id === 1, { r: r.j?.rows, row });
  r = await badm('POST', '/api/import/employees', { rows: [{ line: 2, code: 'ZTIMP2', name: '', branch: '' }], commit: false });
  check('import (admin สาขา): another branch\'s employee cannot be pulled in', r.st === 200 && r.j.rows[0].errors.some((x) => /สาขาอื่น/.test(x)) && r.j.rows[0].name === '', r.j?.rows);
  r = await central('POST', '/api/import/vehicles', { rows: [{ line: 2, plate: 'ZT-IMP1', type: 'x', branch: 'ภูเก็ต' }, { line: 3, plate: 'ZT-B3', type: '', branch: '' }], commit: true, branch_id: 2 });
  row = sql(`SELECT (SELECT branch_id FROM vehicles WHERE plate = 'ZT-IMP1') a, (SELECT branch_id FROM vehicles WHERE plate = 'ZT-B3') b`)[0];
  check('import vehicles (admin กลาง): branch per row, an existing vehicle with an empty cell keeps its branch', r.st === 200 && row.a === 8 && row.b === 4, { r: r.j?.rows, row });

  // ---- branch list
  r = await badm('GET', '/api/branches');
  check('admin สาขา: branch list = their own branch', r.st === 200 && r.j.rows.length === 1 && r.j.rows[0].name === 'หาดใหญ่' && r.j.unassigned === null, r.j);
  r = await badm('POST', '/api/branches', { code: 'ZT1', name: 'ZT สาขาทดสอบ' });
  check('admin สาขา cannot add a branch (403)', r.st === 403, r);
  r = await central('POST', '/api/branches', { code: 'zt1', name: 'ZT สาขาทดสอบ' });
  const newId = r.j?.id;
  check('admin กลาง adds a branch (code upper-cased)', r.st === 201 && sql(`SELECT code FROM branches WHERE id = ${Number(newId)}`)[0]?.code === 'ZT1', r);
  r = await central('PUT', `/api/branches/${newId}`, { code: 'ZT2' });
  const r3 = await central('PUT', `/api/branches/${newId}`, { name: 'หาดใหญ่' });
  check('admin กลาง changes a branch number; a name already used is refused', r.st === 200 && r3.st === 409, { r, r3 });
  r = await central('GET', '/api/branches');
  const hy = r.j?.rows?.find((x) => x.id === 1);
  check('admin กลาง: branch list with vehicle / employee / admin counts and the unassigned count',
    r.st === 200 && r.j.rows.length >= 20 && hy.vehicles >= 1 && hy.employees >= 2 && hy.admins >= 1 && typeof r.j.unassigned?.employees === 'number', { hy, un: r.j?.unassigned });
  r = await s2('GET', '/api/branches');
  check('staff cannot read the branch list API (403)', r.st === 403, r);

  // ---- เฟส 3: admin กลาง views one branch (x-pretrip-branch on reads) + the all-branch table
  const superTok = newSession('super1');
  const viewGet = async (path, branch, method = 'GET', body) => {
    const res = await fetch(BASE + path, {
      method, body: body ? JSON.stringify(body) : undefined,
      headers: { cookie: `__Host-pt_session=${superTok}`, 'x-requested-with': 'pretrip', origin: BASE, 'content-type': 'application/json',
        ...(branch ? { 'x-pretrip-branch': String(branch) } : {}) },
    });
    return { st: res.status, j: await res.json().catch(() => null) };
  };
  r = await viewGet(`/api/vehicle-inspections?date=${TODAY}`, 2);
  let vplates = (r.j ?? []).map((x) => x.plate);
  check('view สาขา 2: vehicle checks of that branch only', r.st === 200 && vplates.includes('ZT-B2') && !vplates.includes('ZT-B1'), vplates);
  r = await viewGet(`/api/vehicle-inspections?date=${TODAY}`);
  vplates = (r.j ?? []).map((x) => x.plate);
  check('no view: every branch', r.st === 200 && vplates.includes('ZT-B2') && vplates.includes('ZT-B1'), vplates);
  r = await viewGet('/api/master', 2);
  check('view: master data stays whole (Settings, names)', r.st === 200 && r.j.central === true && r.j.vehicles.some((v) => v.plate === 'ZT-B1'), r.j?.central);
  r = await viewGet('/api/users', 2);
  check('view: the account list stays whole', r.st === 200 && r.j.some((u) => u.id === 'zt-badm1'), r.st);
  const r4 = await fetch(BASE + `/api/vehicle-inspections?date=${TODAY}`, { headers: { cookie: `__Host-pt_session=${newSession('zt-badm1')}`, 'x-pretrip-branch': '2', 'x-requested-with': 'pretrip' } });
  const p4 = ((await r4.json()) ?? []).map((x) => x.plate);
  check('admin สาขา cannot use the view header to see another branch', r4.status === 200 && !p4.includes('ZT-B2') && p4.includes('ZT-B1'), p4);
  r = await viewGet(`/api/admin/branch-summary?date=${TODAY}`);
  const b1 = r.j?.rows?.find((x) => x.branch_id === 1), b2 = r.j?.rows?.find((x) => x.branch_id === 2);
  check('branch summary: a row per branch with the day\'s checks', r.st === 200 && r.j.date === TODAY && b1?.checked >= 1 && b2?.checked >= 1 && b1.vehicles >= 1 && 'failed' in b1, { b1, b2 });
  r = await viewGet(`/api/admin/branch-summary?date=${TODAY}`, 2);
  check('branch summary stays whole while a branch is viewed', r.st === 200 && r.j.rows.length >= 19, r.st);
  r = await badm('GET', `/api/admin/branch-summary?date=${TODAY}`);
  check('admin สาขา cannot read the all-branch summary (403)', r.st === 403, r);
}

/** delete a vehicle check / PPE sheet: only its team (before: any staff account could, by id) */
async function teamDeleteTests() {
  section('delete: only the team of a check / PPE sheet');
  const staff1 = api(newSession('staff1'));
  const staff2 = api(newSession('staff2')); // staff2: not on 70 1234's team
  const mine = sql(`SELECT id FROM vehicle_inspections WHERE inspect_date = ${q(TODAY)} AND vehicle_id = 'local-veh-701234'`)[0]
    ?? sql(`SELECT id FROM vehicle_inspections WHERE inspect_date = ${q(TODAY)} AND vehicle_id = (SELECT id FROM vehicles WHERE plate = '70 1234')`)[0];
  let r = await staff2('DELETE', `/api/vehicle-inspections/${mine.id}`);
  const still = sql(`SELECT count(*) n FROM vehicle_inspections WHERE id = ${q(mine.id)}`)[0].n;
  check("staff of another team cannot delete a vehicle check by its id (403, kept)", r.st === 403 && still === 1, r);
  // a PPE sheet of EMP02 on 70 1234 (an earlier day: no clash with today's tests), saved by staff1
  sql(`INSERT INTO ppe_inspections (id, inspect_date, employee_id, inspector_id, vehicle_id, created_by)
       VALUES ('zt-ppe-del', ${q(PAST)}, 'EMP02', 'EMP02', (SELECT id FROM vehicles WHERE plate = '70 1234'), 'staff1')`);
  try {
    r = await staff2('DELETE', '/api/ppe-inspections/zt-ppe-del');
    check('staff of another team cannot delete a PPE sheet by its id (403)', r.st === 403, r);
    r = await staff1('DELETE', '/api/ppe-inspections/zt-ppe-del');
    check('who saved the PPE sheet can delete it', r.st === 200 && !sql(`SELECT 1 FROM ppe_inspections WHERE id = 'zt-ppe-del'`).length, r);
  } finally {
    sql(`DELETE FROM ppe_inspections WHERE id = 'zt-ppe-del'`);
  }
}

async function main() {
  if (await portInUse(PORT)) throw new Error(`port ${PORT} is in use — stop the other wrangler dev first`);
  console.log('applying local migrations…');
  wrangler(['d1', 'migrations', 'apply', DB, '--local']);
  prerequisites();
  ACTIVE_ITEMS = sql(`SELECT item_no FROM check_items WHERE active = 1 ORDER BY item_no`).map((x) => x.item_no);
  cleanup(); // leftovers of an interrupted run
  console.log('starting the local Worker…');
  await startWorker();

  const admin = api(newSession('super1'));
  const staffToken = newSession('staff1');
  const staff = api(staffToken);
  // staff1 (EMP01) checks 70 1234 today, unless a check exists already (then it is left as it is)
  const had = sql(`SELECT id FROM vehicle_inspections WHERE inspect_date = ${q(TODAY)} AND vehicle_id = (SELECT id FROM vehicles WHERE plate = '70 1234')`);
  if (!had.length) {
    const r = await staff('POST', '/api/vehicle-inspections', {
      date: TODAY, time: '08:00', dman: 'EMP01', h1: '', h2: '', plate: '70 1234', mileage: '1000', note: '', results: allPass(), photos: {}, defects: {},
    });
    if (r.st !== 200) throw new Error(`could not create the staff vehicle check: ${JSON.stringify(r.j)}`);
    created.checks.push(r.j.id);
  }
  // another team (EMP03, saved by staff2) checks 80-5678 today
  const other = sql(`SELECT id FROM vehicle_inspections WHERE inspect_date = ${q(TODAY)} AND vehicle_id = (SELECT id FROM vehicles WHERE plate = '80-5678')`);
  if (!other.length) {
    sql(`INSERT INTO vehicle_inspections (id, inspect_date, inspect_time, vehicle_id, mileage, dman_id, created_by, updated_by)
         VALUES ('zt-other-team', ${q(TODAY)}, '08:00', (SELECT id FROM vehicles WHERE plate = '80-5678'), 1000, 'EMP03', 'staff2', 'staff2')`);
    created.checks.push('zt-other-team');
  }

  await vehicleCheckTests(staff);
  await photoTests(staffToken);
  await ppePhotoTests(staffToken);
  await storePhotoTests(admin, staffToken, newSession('staff2'));
  await moneyTests(admin, staffToken, newSession('staff2'));
  await arriveTests(admin, staffToken, newSession('staff2'));
  await mileageTests(admin, staffToken, newSession('staff2'));
  await ppeFirstTests(admin);
  await storeLogTests(admin, staff);
  await hiddenEmployeeTests(staff);
  await staffModeTests();
  await firstPasswordTests(admin);
  await vehicleTests(admin);
  await helper3Tests();
  await shipmentTests(admin);
  await branchTests(admin);
  await teamDeleteTests();
}

let crashed = null;
try { await main(); } catch (e) { crashed = e; }
try { cleanup(); } catch (e) { console.error('cleanup failed:', e.message); failed++; }
stopWorker();
if (crashed) { console.error(`\nERROR: ${crashed.message}${crashed.cause ? ` (${crashed.cause.code ?? ''} ${crashed.cause.message ?? crashed.cause})` : ''}\n${crashed.stack?.split('\n').slice(1, 4).join('\n') ?? ''}`); process.exit(2); }
console.log(`\n${failed ? `${failed} FAILED, ${passed} passed` : `ALL PASSED (${passed})`} — local test data removed`);
process.exit(failed ? 1 : 0);
