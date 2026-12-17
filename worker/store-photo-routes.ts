/**
 * บันทึกเวลาร้านค้า (store_photos 0028 + store detail 0029) — new staff page, built from scratch.
 *
 *   GET  /api/store-photos                          today's stores of MY team's vehicle (+ which vehicle / check)
 *   POST /api/store-photos                          body = image: "เพิ่มร้านค้า" = photo of the store front (arrival time)
 *   PATCH /api/store-photos/:id                     { store_type, cases }: ประเภทร้าน + จำนวนลังที่ต้องส่ง (either may be empty)
 *   GET  /api/store-photos/:id/image                the store-front photo
 *   PUT  /api/store-photos/:id/image                body = image: change the store-front photo (arrival time stays)
 *   POST /api/store-photos/:id/start                timer inside the store: start
 *   POST /api/store-photos/:id/end                  timer: stop
 *   POST /api/store-photos/:id/resume               timer: "กดหยุดผิด" — clear the stop, keep counting
 *   PUT  /api/store-photos/:id/equipment/:slot      body = image: before / after photo (fridge_before … rack_after)
 *   GET  /api/store-photos/:id/equipment/:slot      that photo
 *   DELETE /api/store-photos/:id/equipment/:slot    "ลบ" that photo
 *   POST /api/store-photos/:id/safety · GET / DELETE …/safety/:photo   วางกรวย + หนุนล้อ photos (1–10, see below)
 *   DELETE /api/store-photos/:id/image              "ลบ" the store-front photo only — the store stays (arrival time, timer,
 *                                                   equipment photos); a new front photo can be taken (PUT …/image)
 *
 * Rules (same team rule as the vehicle check):
 *   - staff accounts change things; only today's stores (Thai day, server clock); only once today's vehicle check exists
 *   - a store belongs to the VEHICLE and the day: everyone on that check sees and changes the same store
 *   - photos: the team or an admin may open them
 *   - like the old store timer: only after "เริ่มการทำงาน" (box บันทึกก่อนออกงาน) and until "จบงาน";
 *     one store at a time — the next store cannot be added (or timed) while a store's timer is still running,
 *     and "จบงาน" waits for that timer to stop (trip-routes.ts)
 *   - every time is the server's, never the phone's
 *   - FEATURE_STORE_SAFETY = "1": "เริ่มจับเวลาในร้าน" needs at least 1 วางกรวย + หนุนล้อ photo; once the timer started
 *     the last one cannot be deleted
 * Hidden unless the Worker var FEATURE_STORE_LOG is "1" (every route answers 404 otherwise).
 */
import { requireRole, requireStaff, type Actor } from './auth';
import { branchSql } from './branch';
import { HttpError, bad, conflict, json, notFound, readJson } from './http';
import { NOW_SQL, assertMyCheck, audit, type CheckOwner, type Ctx, type Env } from './routes';
import { isDate, photoPlate, todayTH } from './validate';

function requireFeature(env: Env) {
  if (env.FEATURE_STORE_LOG !== '1') throw notFound('ไม่พบ API นี้');
}

const MAX_BYTES = 5 * 1024 * 1024;
const TYPES: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const SLOTS = ['fridge_before', 'fridge_after', 'rack_before', 'rack_after'] as const;
type Slot = (typeof SLOTS)[number];
/** วางกรวย + หนุนล้อ photos (store_safety_photos, migrations 0038–0039): switch FEATURE_STORE_SAFETY, 1–10 per store */
const safetyOn = (env: Env) => env.FEATURE_STORE_SAFETY === '1';
const SAFETY_MAX = 10;

function sniff(b: Uint8Array): string | null {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length > 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
    && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return null;
}

/** the request body as a checked picture (≤ 5 MB, jpeg / png / webp) */
async function readImage(req: Request) {
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (declared > MAX_BYTES) throw new HttpError(413, 'รูปใหญ่เกิน 5 MB');
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (!bytes.length) throw bad('ไม่มีไฟล์รูป');
  if (bytes.length > MAX_BYTES) throw new HttpError(413, 'รูปใหญ่เกิน 5 MB');
  const type = sniff(bytes);
  if (!type) throw new HttpError(415, 'รองรับเฉพาะรูป JPEG, PNG หรือ WebP');
  return { bytes, type };
}

/** stores/2026-11/2026-11-26/ผข4600/20261126-1012_ผข4600_<part>_a1b2c3.jpg (Thai time, server clock) */
function makeKey(plate: string, part: string, type: string, at: string) {
  const th = new Date(Date.parse(at) + 7 * 3_600_000).toISOString();
  const day = th.slice(0, 10);
  const p = photoPlate(plate) || 'car';
  const rand = [...crypto.getRandomValues(new Uint8Array(3))].map((b) => b.toString(16).padStart(2, '0')).join('');
  return { day, key: `stores/${day.slice(0, 7)}/${day}/${p}/${day.replace(/-/g, '')}-${th.slice(11, 13)}${th.slice(14, 16)}_${p}_${part}_${rand}.${TYPES[type]}` };
}

const thaiTime = (iso: string | null | undefined) => (iso ? new Date(Date.parse(iso) + 7 * 3_600_000).toISOString().slice(11, 16) : null);

/** send a picture from R2 (private, revalidated every time) */
async function sendImage(env: Env, key: string, req: Request) {
  const obj = await env.PHOTOS.get(key, { onlyIf: req.headers });
  if (!obj) throw notFound('ไม่พบรูป');
  const headers = new Headers({
    etag: obj.httpEtag,
    'cache-control': 'private, no-cache',
    'x-content-type-options': 'nosniff',
    'content-type': obj.httpMetadata?.contentType ?? 'image/jpeg',
  });
  if (!('body' in obj) || !obj.body) return new Response(null, { status: 304, headers });
  return new Response(obj.body, { headers });
}

type Work = { work_started_at: string | null; work_ended_at: string | null };
type TeamCheck = CheckOwner & Work & { id: string; vehicle_id: string; plate: string; trip_id: string | null; round_no: number | null; shipment_no: string | null };

/** today's vehicle check where this account is on the team (saved it, or is the D-Man / a helper) */
async function myCheckToday(env: Env, actor: Actor): Promise<TeamCheck | null> {
  return env.DB.prepare(
    `SELECT vi.id, vi.vehicle_id, v.plate, vi.created_by, vi.dman_id, vi.helper1_id, vi.helper2_id, vi.helper3_id, t.work_started_at, t.work_ended_at,
            t.id AS trip_id, t.round_no, (SELECT shipment_no FROM shipments WHERE id = t.shipment_id) AS shipment_no
       FROM vehicle_inspections vi JOIN vehicles v ON v.id = vi.vehicle_id
       -- the newest round (shipment) of the day: stores belong to it
       LEFT JOIN trip_activities t ON t.id = (SELECT x.id FROM trip_activities x
         WHERE x.activity_date = vi.inspect_date AND x.vehicle_id = vi.vehicle_id ORDER BY x.round_no DESC LIMIT 1)
      WHERE vi.inspect_date = ?1
        AND (vi.created_by = ?2 OR (?3 IS NOT NULL AND ?3 IN (vi.dman_id, vi.helper1_id, vi.helper2_id, vi.helper3_id)))
      ORDER BY vi.created_at LIMIT 1`,
  ).bind(todayTH(), actor.id, actor.employee_id).first<TeamCheck>();
}

/**
 * the same work rule as the old store timer: stores can be added / changed only after "เริ่มการทำงาน"
 * (box บันทึกก่อนออกงาน) and only until "จบงาน"
 */
function requireWorking(w: Work, plate: string) {
  if (!w.work_started_at) throw bad(`ยังไม่ได้เริ่มการทำงานของรถ ${plate}`);
  if (w.work_ended_at) throw conflict(`รถ ${plate} จบงานแล้ว`);
}

/** a store of this round (work record) whose timer is still running (other than exceptId): its number in the list */
async function runningStore(env: Env, tripId: string | null, exceptId = '') {
  const r = await env.DB.prepare(
    `SELECT (SELECT count(*) FROM store_photos x WHERE x.trip_activity_id = p.trip_activity_id AND x.taken_at <= p.taken_at) AS n
       FROM store_photos p
      WHERE p.trip_activity_id = ?1 AND p.started_at IS NOT NULL AND p.ended_at IS NULL AND p.id <> ?2
      LIMIT 1`,
  ).bind(tripId, exceptId).first<{ n: number }>();
  return r?.n ?? null;
}

type StoreCtx = CheckOwner & Work & {
  id: string; photo_date: string; vehicle_id: string; plate: string; r2_key: string | null; started_at: string | null; ended_at: string | null;
  cancelled_at: string | null; trip_activity_id: string | null;
};
const idOf = (v: string) => {
  if (!/^[0-9a-f-]{1,64}$/.test(v)) throw notFound('ไม่พบร้านนี้');
  return v;
};
/**
 * one store with its team; `change` = staff changing it today (otherwise: reading, admins allowed).
 * A cancelled store (ยกเลิกร้าน) cannot change until "กดผิด" clears the cancel (`allowCancelled` for the cancel routes).
 */
async function storeCtx(env: Env, actor: Actor, id: string, change: boolean, allowCancelled = false): Promise<StoreCtx> {
  const s = await env.DB.prepare(
    `SELECT p.id, p.photo_date, p.vehicle_id, p.r2_key, p.started_at, p.ended_at, p.cancelled_at, v.plate, p.branch_id, p.trip_activity_id,
            vi.created_by, vi.dman_id, vi.helper1_id, vi.helper2_id, vi.helper3_id, t.work_started_at, t.work_ended_at
       FROM store_photos p
       JOIN vehicles v ON v.id = p.vehicle_id
       LEFT JOIN vehicle_inspections vi ON vi.id = p.vehicle_inspection_id
       LEFT JOIN trip_activities t ON t.id = p.trip_activity_id
      WHERE p.id = ?1`,
  ).bind(idOf(id)).first<StoreCtx>();
  if (!s) throw notFound('ไม่พบร้านนี้');
  if (change) {
    requireStaff(actor);
    if (s.photo_date !== todayTH()) throw bad('แก้ไขได้เฉพาะร้านของวันนี้');
  }
  assertMyCheck(actor, s, s.plate); // admin, or the vehicle's team that day
  if (change) requireWorking(s, s.plate);
  if (change && s.cancelled_at && !allowCancelled) throw conflict('ร้านนี้ยกเลิกแล้ว');
  return s;
}

type Row = {
  id: string; taken_at: string; photo_replaced_at: string | null; started_at: string | null; ended_at: string | null;
  created_by: string | null; by_name: string | null; equipment: string | null; safety: string | null; has_photo: number;
  store_type: string | null; cases: number | null;
  cancelled_at: string | null; cancel_reason: string | null; cancel_note: string | null; cancelled_by_name: string | null;
};
function out(r: Row) {
  const eq = (r.equipment ? JSON.parse(r.equipment) : []) as { slot: Slot; taken_at: string; by: string | null }[];
  return {
    id: r.id, taken_at: r.taken_at, time: thaiTime(r.taken_at), by: r.by_name || r.created_by || '',
    has_photo: !!r.has_photo, store_type: r.store_type, cases: r.cases, photo_replaced_at: r.photo_replaced_at, started_at: r.started_at, ended_at: r.ended_at,
    cancel: r.cancelled_at ? { at: r.cancelled_at, time: thaiTime(r.cancelled_at), reason: r.cancel_reason ?? 'other', note: r.cancel_note ?? '', by: r.cancelled_by_name ?? '' } : null,
    equipment: Object.fromEntries(eq.map((e) => [e.slot, { taken_at: e.taken_at, time: thaiTime(e.taken_at), by: e.by ?? '' }])),
    // วางกรวย + หนุนล้อ: oldest first (null = switch off)
    safety: r.safety === null ? null : (JSON.parse(r.safety) as { id: string; taken_at: string; by: string | null }[])
      .sort((a, b) => a.taken_at.localeCompare(b.taken_at)).map((x) => ({ id: x.id, taken_at: x.taken_at, time: thaiTime(x.taken_at), by: x.by ?? '' })),
  };
}
/** the store rows, with the safety photos only where that switch (and table) is on */
const rowSql = (env: Env) => ROW_SQL.replace('NULL AS safety', safetyOn(env) ? SAFETY_COL : 'NULL AS safety');
const SAFETY_COL = `(SELECT json_group_array(json_object('id', w.id, 'taken_at', w.taken_at,
                   'by', (SELECT coalesce(nullif(u4.display_name, ''), e4.name, w.created_by)
                            FROM users u4 LEFT JOIN employees e4 ON e4.id = u4.employee_id WHERE u4.id = w.created_by)))
            FROM store_safety_photos w WHERE w.store_photo_id = p.id) AS safety`;
const ROW_SQL = `
  SELECT p.id, p.taken_at, p.photo_replaced_at, p.started_at, p.ended_at, p.created_by, p.r2_key IS NOT NULL AS has_photo,
         p.store_type, p.cases, p.cancelled_at, p.cancel_reason, p.cancel_note,
         (SELECT coalesce(nullif(u3.display_name, ''), e3.name, p.cancelled_by) FROM users u3 LEFT JOIN employees e3 ON e3.id = u3.employee_id
           WHERE u3.id = p.cancelled_by) AS cancelled_by_name,
         coalesce(nullif(u.display_name, ''), e.name) AS by_name,
         (SELECT json_group_array(json_object('slot', q.slot, 'taken_at', q.taken_at,
                   'by', (SELECT coalesce(nullif(u2.display_name, ''), e2.name, q.created_by)
                            FROM users u2 LEFT JOIN employees e2 ON e2.id = u2.employee_id WHERE u2.id = q.created_by)))
            FROM store_equipment_photos q WHERE q.store_photo_id = p.id) AS equipment,
         NULL AS safety
    FROM store_photos p
    LEFT JOIN users u ON u.id = p.created_by
    LEFT JOIN employees e ON e.id = u.employee_id`;
const oneRow = async (env: Env, id: string) => out((await env.DB.prepare(`${rowSql(env)} WHERE p.id = ?1`).bind(id).first<Row>())!);

export async function listStorePhotos({ env, actor }: Ctx) {
  requireFeature(env);
  requireStaff(actor);
  const c = await myCheckToday(env, actor);
  if (!c) return json({ date: todayTH(), check: null, work: null, rows: [] });
  // the stores of the newest round only (each shipment round has its own store list)
  const { results } = c.trip_id
    ? await env.DB.prepare(`${rowSql(env)} WHERE p.trip_activity_id = ?1 ORDER BY p.taken_at`).bind(c.trip_id).all<Row>()
    : { results: [] as Row[] };
  return json({
    date: todayTH(), check: { id: c.id, plate: c.plate },
    work: { started_at: c.work_started_at, ended_at: c.work_ended_at, round_no: c.round_no, shipment_no: c.shipment_no },
    rows: results.map(out),
  });
}

export async function addStorePhoto({ env, actor, req }: Ctx) {
  requireFeature(env);
  requireStaff(actor);
  const c = await myCheckToday(env, actor);
  if (!c) throw bad('ยังไม่มีการตรวจรถของทีมคุณวันนี้');
  requireWorking(c, c.plate);
  // one store at a time (old store-timer rule): stop the timer of the store before going to the next one
  const open = await runningStore(env, c.trip_id);
  if (open) throw conflict(`ยังจับเวลาร้านที่ ${open} อยู่`);
  const { bytes, type } = await readImage(req);
  const takenAt = new Date().toISOString();
  const { day, key } = makeKey(c.plate, 'store', type, takenAt);
  const id = crypto.randomUUID();
  await env.PHOTOS.put(key, bytes, { httpMetadata: { contentType: type }, customMetadata: { uploadedBy: actor.id } });
  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO store_photos (id, photo_date, vehicle_id, vehicle_inspection_id, r2_key, content_type, size_bytes, taken_at, created_by, branch_id, trip_activity_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, (SELECT branch_id FROM vehicles WHERE id = ?3), ?10)`,
      ).bind(id, day, c.vehicle_id, c.id, key, type, bytes.length, takenAt, actor.id, c.trip_id),
      audit(env, actor, 'create', 'store_photos', id, { plate: c.plate }),
    ]);
  } catch (e) {
    await env.PHOTOS.delete(key).catch(() => {}); // no row → no file left behind
    throw e;
  }
  return json(await oneRow(env, id), 201);
}

export async function getStorePhoto({ env, actor, params, req }: Ctx) {
  requireFeature(env);
  const s = await storeCtx(env, actor, params[0], false);
  if (!s.r2_key) throw notFound('ร้านนี้ยังไม่มีรูปหน้าร้าน');
  return sendImage(env, s.r2_key, req);
}

/** take the store-front photo again (also after "ลบ"): new file, old file removed; the arrival time stays */
export async function replaceStorePhoto({ env, actor, params, req }: Ctx) {
  requireFeature(env);
  const s = await storeCtx(env, actor, params[0], true);
  const { bytes, type } = await readImage(req);
  const at = new Date().toISOString();
  const { key } = makeKey(s.plate, 'store', type, at);
  await env.PHOTOS.put(key, bytes, { httpMetadata: { contentType: type }, customMetadata: { uploadedBy: actor.id } });
  try {
    await env.DB.batch([
      env.DB.prepare(`UPDATE store_photos SET r2_key = ?2, content_type = ?3, size_bytes = ?4, photo_replaced_at = ?5 WHERE id = ?1`)
        .bind(s.id, key, type, bytes.length, at),
      audit(env, actor, 'update', 'store_photos', s.id, { photo: 'replaced' }),
    ]);
  } catch (e) {
    await env.PHOTOS.delete(key).catch(() => {});
    throw e;
  }
  if (s.r2_key) await env.PHOTOS.delete(s.r2_key).catch(() => {});
  return json(await oneRow(env, s.id));
}

/** "ลบ" the store-front photo: only the photo goes — the store, its arrival time, timer and equipment photos stay */
export async function deleteStoreFrontPhoto({ env, actor, params }: Ctx) {
  requireFeature(env);
  const s = await storeCtx(env, actor, params[0], true);
  if (!s.r2_key) throw notFound('รูปหน้าร้านถูกลบไปแล้ว');
  await env.DB.batch([
    env.DB.prepare(`UPDATE store_photos SET r2_key = NULL, content_type = NULL, size_bytes = NULL WHERE id = ?1`).bind(s.id),
    audit(env, actor, 'update', 'store_photos', s.id, { photo: 'deleted' }),
  ]);
  await env.PHOTOS.delete(s.r2_key).catch(() => {});
  return json(await oneRow(env, s.id));
}

/** store types (same codes as STORE_TYPES in src/lib/storeVisit.ts) */
const STORE_TYPES = new Set(['wholesale', 'general', 'restaurant', 'hotel']);

/** ประเภทร้าน + จำนวนลังที่ต้องส่ง: both optional ('' / null = not filled in) */
export async function saveStoreInfo({ env, actor, params, req }: Ctx) {
  requireFeature(env);
  const s = await storeCtx(env, actor, params[0], true);
  const b = await readJson(req);
  const type = b.store_type === null || b.store_type === undefined || b.store_type === '' ? null : String(b.store_type);
  if (type !== null && !STORE_TYPES.has(type)) throw bad('ประเภทร้านไม่ถูกต้อง');
  let cases: number | null = null;
  if (b.cases !== null && b.cases !== undefined && b.cases !== '') {
    const t = String(b.cases).replace(/,/g, '').trim();
    if (!/^\d{1,6}$/.test(t) || Number(t) > 100000) throw bad('จำนวนลังต้องเป็นเลขจำนวนเต็ม 0–100,000');
    cases = Number(t);
  }
  await env.DB.batch([
    env.DB.prepare(`UPDATE store_photos SET store_type = ?2, cases = ?3, info_updated_at = ${NOW_SQL} WHERE id = ?1`).bind(s.id, type, cases),
    audit(env, actor, 'update', 'store_photos', s.id, { store_type: type, cases }),
  ]);
  return json(await oneRow(env, s.id));
}

/** timer inside the store: start → stop → (stopped by mistake) resume */
async function timer(ctx: Ctx, action: 'start' | 'end' | 'resume') {
  const { env, actor, params } = ctx;
  requireFeature(env);
  const s = await storeCtx(env, actor, params[0], true);
  if (action !== 'end') {
    const open = await runningStore(env, s.trip_activity_id, s.id);
    if (open) throw conflict(`ยังจับเวลาร้านที่ ${open} อยู่`);
  }
  if (action === 'start') {
    if (s.started_at) throw conflict('ร้านนี้เริ่มจับเวลาไปแล้ว');
    await env.DB.prepare(`UPDATE store_photos SET started_at = ${NOW_SQL} WHERE id = ?1 AND started_at IS NULL`).bind(s.id).run();
  } else if (action === 'end') {
    if (!s.started_at) throw bad('ยังไม่ได้เริ่มจับเวลาในร้านนี้');
    if (s.ended_at) throw conflict('ร้านนี้หยุดจับเวลาไปแล้ว');
    await env.DB.prepare(`UPDATE store_photos SET ended_at = ${NOW_SQL} WHERE id = ?1 AND ended_at IS NULL`).bind(s.id).run();
  } else {
    if (!s.ended_at) throw conflict('ร้านนี้ยังจับเวลาอยู่');
    await env.DB.prepare(`UPDATE store_photos SET ended_at = NULL WHERE id = ?1`).bind(s.id).run();
  }
  return json(await oneRow(env, s.id));
}
export const startStoreTimer = (c: Ctx) => timer(c, 'start');
export const endStoreTimer = (c: Ctx) => timer(c, 'end');
export const resumeStoreTimer = (c: Ctx) => timer(c, 'resume');

const slotOf = (v: string): Slot => {
  if (!(SLOTS as readonly string[]).includes(v)) throw notFound('ไม่พบช่องรูปนี้');
  return v as Slot;
};

/** before / after photo of the fridge or the rack: add, or replace (the old file is removed) */
export async function putEquipmentPhoto({ env, actor, params, req }: Ctx) {
  requireFeature(env);
  const slot = slotOf(params[1]);
  const s = await storeCtx(env, actor, params[0], true);
  const { bytes, type } = await readImage(req);
  const at = new Date().toISOString();
  const { key } = makeKey(s.plate, slot.replace('_', '-'), type, at);
  const old = await env.DB.prepare(`SELECT r2_key FROM store_equipment_photos WHERE store_photo_id = ?1 AND slot = ?2`)
    .bind(s.id, slot).first<{ r2_key: string }>();
  await env.PHOTOS.put(key, bytes, { httpMetadata: { contentType: type }, customMetadata: { uploadedBy: actor.id } });
  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO store_equipment_photos (store_photo_id, slot, r2_key, content_type, size_bytes, taken_at, created_by)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT (store_photo_id, slot) DO UPDATE SET
           r2_key = excluded.r2_key, content_type = excluded.content_type, size_bytes = excluded.size_bytes,
           taken_at = excluded.taken_at, created_by = excluded.created_by`,
      ).bind(s.id, slot, key, type, bytes.length, at, actor.id),
      audit(env, actor, old ? 'update' : 'create', 'store_equipment_photos', `${s.id}/${slot}`, { slot }),
    ]);
  } catch (e) {
    await env.PHOTOS.delete(key).catch(() => {});
    throw e;
  }
  if (old) await env.PHOTOS.delete(old.r2_key).catch(() => {});
  return json(await oneRow(env, s.id));
}

/** "ลบ" an equipment photo: the row and its file */
export async function deleteEquipmentPhoto({ env, actor, params }: Ctx) {
  requireFeature(env);
  const slot = slotOf(params[1]);
  const s = await storeCtx(env, actor, params[0], true);
  const old = await env.DB.prepare(`SELECT r2_key FROM store_equipment_photos WHERE store_photo_id = ?1 AND slot = ?2`)
    .bind(s.id, slot).first<{ r2_key: string }>();
  if (!old) throw notFound('รูปนี้ถูกลบไปแล้ว');
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM store_equipment_photos WHERE store_photo_id = ?1 AND slot = ?2`).bind(s.id, slot),
    audit(env, actor, 'delete', 'store_equipment_photos', `${s.id}/${slot}`, { slot }),
  ]);
  await env.PHOTOS.delete(old.r2_key).catch(() => {});
  return json(await oneRow(env, s.id));
}

export async function getEquipmentPhoto({ env, actor, params, req }: Ctx) {
  requireFeature(env);
  const slot = slotOf(params[1]);
  const s = await storeCtx(env, actor, params[0], false);
  const r = await env.DB.prepare(`SELECT r2_key FROM store_equipment_photos WHERE store_photo_id = ?1 AND slot = ?2`)
    .bind(s.id, slot).first<{ r2_key: string }>();
  if (!r) throw notFound('ยังไม่มีรูปนี้');
  return sendImage(env, r.r2_key, req);
}

/* ------------------------------------------------------------------------------------------------------------------
 * วางกรวย + หนุนล้อ (store_safety_photos, migrations 0038–0039, switch FEATURE_STORE_SAFETY): 1–10 photos per store.
 *   POST   /api/store-photos/:id/safety          body = image: add one
 *   GET    /api/store-photos/:id/safety/:photo   that photo (team or admin)
 *   DELETE /api/store-photos/:id/safety/:photo   "ลบ" (the timer does not wait for these photos)
 * ---------------------------------------------------------------------------------------------------------------- */
function requireSafety(env: Env) {
  requireFeature(env);
  if (!safetyOn(env)) throw notFound('ไม่พบ API นี้');
}
const safetyId = (v: string) => {
  if (!/^[0-9a-f]{32}$/.test(v)) throw notFound('ไม่พบรูปนี้');
  return v;
};

export async function addSafetyPhoto({ env, actor, params, req }: Ctx) {
  requireSafety(env);
  const s = await storeCtx(env, actor, params[0], true);
  const n = await env.DB.prepare(`SELECT count(*) AS n FROM store_safety_photos WHERE store_photo_id = ?1`).bind(s.id).first<number>('n');
  if ((n ?? 0) >= SAFETY_MAX) throw conflict(`ถ่ายรูปวางกรวยได้สูงสุด ${SAFETY_MAX} รูปต่อร้าน`);
  const { bytes, type } = await readImage(req);
  const at = new Date().toISOString();
  const { key } = makeKey(s.plate, 'safety', type, at);
  await env.PHOTOS.put(key, bytes, { httpMetadata: { contentType: type }, customMetadata: { uploadedBy: actor.id } });
  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO store_safety_photos (store_photo_id, r2_key, content_type, size_bytes, taken_at, created_by) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
      ).bind(s.id, key, type, bytes.length, at, actor.id),
      audit(env, actor, 'create', 'store_safety_photos', s.id, { r2_key: key }),
    ]);
  } catch (e) {
    await env.PHOTOS.delete(key).catch(() => {});
    if (/STORE_SAFETY_MAX/.test(String(e))) throw conflict(`ถ่ายรูปวางกรวยได้สูงสุด ${SAFETY_MAX} รูปต่อร้าน`);
    throw e;
  }
  return json(await oneRow(env, s.id));
}

export async function deleteSafetyPhoto({ env, actor, params }: Ctx) {
  requireSafety(env);
  const s = await storeCtx(env, actor, params[0], true);
  const pid = safetyId(params[1]);
  const old = await env.DB.prepare(
    `SELECT r2_key FROM store_safety_photos WHERE id = ?2 AND store_photo_id = ?1`,
  ).bind(s.id, pid).first<{ r2_key: string }>();
  if (!old) throw notFound('รูปนี้ถูกลบไปแล้ว');
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM store_safety_photos WHERE id = ?1`).bind(pid),
    audit(env, actor, 'delete', 'store_safety_photos', s.id, { r2_key: old.r2_key }),
  ]);
  await env.PHOTOS.delete(old.r2_key).catch(() => {});
  return json(await oneRow(env, s.id));
}

export async function getSafetyPhoto({ env, actor, params, req }: Ctx) {
  requireSafety(env);
  const s = await storeCtx(env, actor, params[0], false);
  const r = await env.DB.prepare(`SELECT r2_key FROM store_safety_photos WHERE id = ?1 AND store_photo_id = ?2`)
    .bind(safetyId(params[1]), s.id).first<{ r2_key: string }>();
  if (!r) throw notFound('ไม่พบรูปนี้');
  return sendImage(env, r.r2_key, req);
}

/* ------------------------------------------------------------------------------------------------------------------
 * Admin home → "ข้อมูลเวลาร้านค้า": every vehicle's work day in a date range (at most 31 days)
 *   GET /api/admin/store-log?from=YYYY-MM-DD&to=YYYY-MM-DD
 * One row per round (shipment): a vehicle that delivers twice a day has 2 rows, each with its own เลข Shipment.
 *   → { from, to, money, days: [{ date, plate, trip_id, round_no, shipment_no, dman, work_started_at, work_ended_at, arrive, money, stores: [store rows] }] }
 * Two reads, both on an index: trip_activities (activity_date, vehicle_id) and store_photos (photo_date, vehicle_id, taken_at).
 * Photos open through the normal store photo links (admins may read them).
 * ---------------------------------------------------------------------------------------------------------------- */
type TripDay = {
  id: string; activity_date: string; vehicle_id: string; plate: string; dman: string | null;
  work_started_at: string | null; work_ended_at: string | null; handed_at: string | null; money_by: string | null;
  arrived_at: string | null; arrive_by: string | null; round_no: number; shipment_no: string | null;
};

export async function adminStoreLog({ env, actor, url }: Ctx) {
  requireFeature(env);
  requireRole(actor, 'admin');
  const from = url.searchParams.get('from') ?? '';
  const to = url.searchParams.get('to') ?? '';
  if (!isDate(from) || !isDate(to)) throw bad('พารามิเตอร์ from / to ไม่ถูกต้อง');
  if (from > to) throw bad('วันที่เริ่มต้องไม่เกินวันที่สิ้นสุด');
  if ((Date.parse(to) - Date.parse(from)) / 86_400_000 > 30) throw bad('เลือกช่วงวันที่ได้ไม่เกิน 31 วัน');
  // money stamps only where that feature (and its table, migration 0032) is switched on
  const money = env.FEATURE_MONEY_HANDOVER === '1';
  // ถึงสาขา only where its switch (and table, migration 0036) is on
  const arrive = money && env.FEATURE_BRANCH_ARRIVAL === '1';
  const [trips, stores] = await env.DB.batch([
    env.DB.prepare(
      `SELECT t.id, t.activity_date, t.vehicle_id, v.plate, coalesce(e.name, t.dman_id) AS dman, t.work_started_at, t.work_ended_at,
              t.round_no, (SELECT shipment_no FROM shipments WHERE id = t.shipment_id) AS shipment_no,
              ${money ? `m.handed_at, coalesce(nullif(mu.display_name, ''), me.name, m.handed_by) AS money_by` : 'NULL AS handed_at, NULL AS money_by'},
              ${arrive ? `a.arrived_at, coalesce(nullif(au.display_name, ''), ae.name, a.arrived_by) AS arrive_by` : 'NULL AS arrived_at, NULL AS arrive_by'}
         FROM trip_activities t
         JOIN vehicles v ON v.id = t.vehicle_id
         LEFT JOIN employees e ON e.id = t.dman_id
         ${money ? `LEFT JOIN trip_money_handovers m ON m.trip_activity_id = t.id
         LEFT JOIN users mu ON mu.id = m.handed_by
         LEFT JOIN employees me ON me.id = mu.employee_id` : ''}
         ${arrive ? `LEFT JOIN trip_branch_arrivals a ON a.trip_activity_id = t.id
         LEFT JOIN users au ON au.id = a.arrived_by
         LEFT JOIN employees ae ON ae.id = au.employee_id` : ''}
        WHERE t.activity_date BETWEEN ?1 AND ?2${branchSql(actor, 't.branch_id')}`,
    ).bind(from, to),
    env.DB.prepare(
      `${rowSql(env).replace('SELECT p.id,', 'SELECT p.photo_date, p.vehicle_id, p.trip_activity_id, (SELECT plate FROM vehicles WHERE id = p.vehicle_id) AS plate, p.id,')}
        WHERE p.photo_date BETWEEN ?1 AND ?2${branchSql(actor, 'p.branch_id')} ORDER BY p.taken_at`,
    ).bind(from, to),
  ]);
  type Day = {
    date: string; plate: string; trip_id: string | null; round_no: number; shipment_no: string | null; dman: string;
    work_started_at: string | null; work_ended_at: string | null;
    arrive: { arrived_at: string; time: string | null; by: string } | null;
    money: { handed_at: string; time: string | null; by: string } | null; stores: ReturnType<typeof out>[];
  };
  const days = new Map<string, Day>();
  for (const t of trips.results as TripDay[]) {
    days.set(t.id, {
      date: t.activity_date, plate: t.plate, trip_id: t.id, round_no: t.round_no, shipment_no: t.shipment_no, dman: t.dman ?? '',
      work_started_at: t.work_started_at, work_ended_at: t.work_ended_at,
      arrive: t.arrived_at ? { arrived_at: t.arrived_at, time: thaiTime(t.arrived_at), by: t.arrive_by ?? '' } : null,
      money: t.handed_at ? { handed_at: t.handed_at, time: thaiTime(t.handed_at), by: t.money_by ?? '' } : null, stores: [],
    });
  }
  for (const r of stores.results as (Row & { photo_date: string; vehicle_id: string; trip_activity_id: string | null; plate: string })[]) {
    const k = r.trip_activity_id ?? `${r.photo_date}|${r.vehicle_id}`;
    let d = days.get(k);
    if (!d) {
      d = { date: r.photo_date, plate: r.plate, trip_id: null, round_no: 1, shipment_no: null, dman: '', work_started_at: null, work_ended_at: null, arrive: null, money: null, stores: [] };
      days.set(k, d);
    }
    d.stores.push(out(r));
  }
  const list = [...days.values()].sort((a, b) => b.date.localeCompare(a.date) || a.plate.localeCompare(b.plate, 'th') || a.round_no - b.round_no);
  return json({ from, to, money, arrive, days: list });
}

/* ------------------------------------------------------------------------------------------------------------------
 * "ยกเลิกร้าน" (migration 0034): the store stays, marked cancelled with a reason; "กดผิด" (uncancel) clears it.
 *   POST /api/store-photos/:id/cancel   { reason: no_receiver | closed | refused | mistake | other, note? }
 *   POST /api/store-photos/:id/uncancel
 * Cancelling a store whose timer still runs stops the timer (so the next store can start).
 * ---------------------------------------------------------------------------------------------------------------- */
const CANCEL_REASONS = new Set(['no_receiver', 'closed', 'refused', 'mistake', 'other']);

export async function cancelStore({ env, actor, params, req }: Ctx) {
  requireFeature(env);
  const s = await storeCtx(env, actor, params[0], true, true);
  if (s.cancelled_at) throw conflict('ร้านนี้ยกเลิกไปแล้ว');
  const b = await readJson(req);
  const reason = String(b.reason ?? '');
  if (!CANCEL_REASONS.has(reason)) throw bad('เลือกเหตุผลที่ยกเลิกร้าน');
  const note = typeof b.note === 'string' ? b.note.trim().slice(0, 200) : '';
  if (reason === 'other' && !note) throw bad('เลือก "อื่นๆ" ต้องพิมพ์เหตุผล');
  const stop = s.started_at && !s.ended_at; // timer still running → stop it now
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE store_photos SET cancelled_at = ${NOW_SQL}, cancelled_by = ?2, cancel_reason = ?3, cancel_note = nullif(?4, ''),
              ended_at = CASE WHEN ?5 = 1 THEN ${NOW_SQL} ELSE ended_at END
        WHERE id = ?1 AND cancelled_at IS NULL`,
    ).bind(s.id, actor.id, reason, note, stop ? 1 : 0),
    audit(env, actor, 'update', 'store_photos', s.id, { cancel: reason, note: note || undefined, timer_stopped: stop || undefined }),
  ]);
  return json(await oneRow(env, s.id));
}

export async function uncancelStore({ env, actor, params }: Ctx) {
  requireFeature(env);
  const s = await storeCtx(env, actor, params[0], true, true);
  if (!s.cancelled_at) throw conflict('ร้านนี้ไม่ได้ยกเลิก');
  await env.DB.batch([
    env.DB.prepare(`UPDATE store_photos SET cancelled_at = NULL, cancelled_by = NULL, cancel_reason = NULL, cancel_note = NULL WHERE id = ?1`).bind(s.id),
    audit(env, actor, 'update', 'store_photos', s.id, { cancel: null }),
  ]);
  return json(await oneRow(env, s.id));
}
