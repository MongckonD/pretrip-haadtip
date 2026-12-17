/**
 * Time activities = the work clock of a vehicle's team for one day.
 *   POST /api/trip-activities/start      "เริ่มการทำงาน": creates today's record, start time stamped by the server
 *   POST /api/trip-activities/:id/end    "จบงาน / หยุดเวลาทำงาน": end time stamped by the server
 * 1 record = 1 vehicle / 1 day, tied to that day's vehicle check (vehicle + D-Man come from it).
 * "จบงาน" is refused while a store timer (บันทึกเวลาร้านค้า) still runs.
 */
import { requireRole, requireStaff } from './auth';
import { assertBranch, branchSql } from './branch';
import { bad, conflict, json, notFound, readJson } from './http';
import { NOW_SQL, assertMyCheck, audit, dateFilter, findVehicleByPlate, type CheckOwner, type Ctx } from './routes';
import { plate, todayTH } from './validate';

type Row = Record<string, unknown>;

function tripOut(r: Row) {
  return {
    id: r.id, activity_date: r.activity_date, month: r.month,
    start_time: r.start_time, end_time: r.end_time ?? null,
    vehicle_id: r.vehicle_id, plate: r.plate, vehicle_type: r.vehicle_type,
    dman_id: r.dman_id, dman_name: r.dman_name,
    vehicle_inspection_id: r.vehicle_inspection_id, inspected: r.inspected === 1,
    work_started_at: r.work_started_at, work_ended_at: r.work_ended_at ?? null,
    work_minutes: r.work_minutes ?? null, work_status: r.work_status,
    created_by: r.created_by, updated_by: r.updated_by, created_at: r.created_at, updated_at: r.updated_at,
  };
}

export async function listTripActivities({ env, url, actor }: Ctx) {
  const f = dateFilter(url);
  const where = f.sql.replace('inspect_date', 'activity_date') + branchSql(actor, 'branch_id');
  const { results } = await env.DB.prepare(
    `SELECT * FROM v_trip_activity_summary WHERE ${where} ORDER BY activity_date, work_started_at, plate`,
  ).bind(...f.args).all<Row>();
  return json(results.map(tripOut));
}

export async function deleteTripActivity({ env, actor, params }: Ctx) {
  requireStaff(actor);
  const id = decodeURIComponent(params[0]);
  const cur = await env.DB.prepare(
    `SELECT t.id, t.activity_date, t.created_by AS trip_by, v.plate, vi.created_by, coalesce(vi.dman_id, t.dman_id) AS dman_id,
            vi.helper1_id, vi.helper2_id, vi.helper3_id
       FROM trip_activities t JOIN vehicles v ON v.id = t.vehicle_id
       LEFT JOIN vehicle_inspections vi ON vi.id = t.vehicle_inspection_id
      WHERE t.id = ?1`,
  ).bind(id).first<CheckOwner & { id: string; activity_date: string; trip_by: string | null; plate: string }>();
  if (!cur) throw notFound('ไม่พบบันทึกนี้');
  // same team rule as start / end (before: any staff account could delete any vehicle's record)
  if (cur.trip_by !== actor.id) assertMyCheck(actor, cur, cur.plate);
  await env.DB.batch([
    audit(env, actor, 'delete', 'trip_activities', id, { date: cur.activity_date, plate: cur.plate }),
    env.DB.prepare(`DELETE FROM trip_activities WHERE id = ?1`).bind(id),
  ]);
  return json({ ok: true });
}

/** POST /api/trip-activities/start { plate } — starts the work clock: today's record of this vehicle, time = now */
export async function startWork({ env, actor, req }: Ctx) {
  requireStaff(actor);
  const b = await readJson(req);
  const p = plate(b.plate);
  const date = todayTH();
  const vehicle = await findVehicleByPlate(env, p);
  if (!vehicle) throw bad(`ยังไม่ได้ลงทะเบียนรถ ${p}`);
  const vi = await env.DB.prepare(
    `SELECT id, created_by, dman_id, helper1_id, helper2_id, helper3_id FROM vehicle_inspections WHERE inspect_date = ?1 AND vehicle_id = ?2`,
  ).bind(date, vehicle.id).first<CheckOwner & { id: string }>();
  if (!vi) throw bad(`ยังไม่ได้ตรวจรถทะเบียน ${vehicle.plate} วันนี้`);
  assertMyCheck(actor, vi, vehicle.plate);
  const cur = await env.DB.prepare(`SELECT id FROM trip_activities WHERE activity_date = ?1 AND vehicle_id = ?2`)
    .bind(date, vehicle.id).first<{ id: string }>();
  if (cur) throw conflict(`รถ ${vehicle.plate} เริ่มการทำงานของวันนี้ไปแล้ว`);

  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO trip_activities (id, activity_date, vehicle_id, dman_id, vehicle_inspection_id,
         created_by, updated_by, work_started_at, work_started_by, branch_id)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7, ?6, (SELECT branch_id FROM vehicles WHERE id = ?3))`,
    ).bind(id, date, vehicle.id, vi.dman_id, vi.id, actor.id, now),
    audit(env, actor, 'create', 'trip_activities', id, { date, plate: vehicle.plate, work_started_at: now }),
  ]);
  return json({ id, work_started_at: now });
}

/** POST /api/trip-activities/:id/end — stops the work clock */
export async function endWork({ env, actor, params }: Ctx) {
  requireStaff(actor);
  const id = decodeURIComponent(params[0]);
  const cur = await env.DB.prepare(
    `SELECT t.work_ended_at, t.created_by AS trip_by, v.plate, vi.created_by, coalesce(vi.dman_id, t.dman_id) AS dman_id, vi.helper1_id, vi.helper2_id, vi.helper3_id
     FROM trip_activities t JOIN vehicles v ON v.id = t.vehicle_id
     LEFT JOIN vehicle_inspections vi ON vi.id = t.vehicle_inspection_id
     WHERE t.id = ?1`,
  ).bind(id).first<CheckOwner & { work_ended_at: string | null; trip_by: string | null; plate: string }>();
  if (!cur) throw notFound('ไม่พบบันทึกนี้');
  // whoever started the clock may stop it; otherwise the same team rule as the start
  if (cur.trip_by !== actor.id) assertMyCheck(actor, cur, cur.plate);
  if (cur.work_ended_at) throw conflict('จบงานไปแล้ว');
  // บันทึกเวลาร้านค้า (store_photos, only where FEATURE_STORE_LOG is on): a store whose timer still runs blocks "จบงาน"
  if (env.FEATURE_STORE_LOG === '1') {
    const running = await env.DB.prepare(
      `SELECT (SELECT count(*) FROM store_photos x WHERE x.photo_date = p.photo_date AND x.vehicle_id = p.vehicle_id AND x.taken_at <= p.taken_at) AS n
         FROM trip_activities t JOIN store_photos p ON p.photo_date = t.activity_date AND p.vehicle_id = t.vehicle_id
        WHERE t.id = ?1 AND p.started_at IS NOT NULL AND p.ended_at IS NULL LIMIT 1`,
    ).bind(id).first<{ n: number }>();
    if (running) throw conflict(`ยังจับเวลาร้านที่ ${running.n} อยู่`);
  }
  // เลขไมล์กลับถึงสาขา (switch FEATURE_RETURN_MILEAGE): needed before "จบงาน" (checked after the store rules)
  if (env.FEATURE_RETURN_MILEAGE === '1'
    && !(await env.DB.prepare(`SELECT 1 AS x FROM trip_return_mileages WHERE trip_activity_id = ?1`).bind(id).first())) {
    throw conflict('บันทึกเลขไมล์กลับถึงสาขาก่อนจบงาน');
  }
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE trip_activities SET work_ended_at = ?2, work_ended_by = ?3, updated_by = ?3, updated_at = ${NOW_SQL}
       WHERE id = ?1 AND work_ended_at IS NULL`,
    ).bind(id, now, actor.id),
    audit(env, actor, 'update', 'trip_activities', id, { work_ended_at: now }),
  ]);
  return json({ id, work_ended_at: now });
}

/**
 * POST /api/admin/trip-activities/:id/end — admin ends a work day the team forgot to end (switch FEATURE_RETURN_MILEAGE).
 * The end time is the last thing the team saved that day (store arrival / timer stop / cancel / photos, ถึงสาขา,
 * ส่งมอบเงิน, เลขไมล์กลับ); with nothing after the start: now for today, the start (0 minutes) for an earlier day.
 * No return mileage needed. The only rule: a store whose timer still runs keeps it refused.
 */
export async function adminEndWork({ env, actor, params }: Ctx) {
  if (env.FEATURE_RETURN_MILEAGE !== '1') throw notFound('ไม่พบ API นี้');
  requireRole(actor, 'admin');
  const id = decodeURIComponent(params[0]);
  const cur = await env.DB.prepare(
    `SELECT t.activity_date, t.work_started_at, t.work_ended_at, t.branch_id, v.plate FROM trip_activities t JOIN vehicles v ON v.id = t.vehicle_id WHERE t.id = ?1`,
  ).bind(id).first<{ activity_date: string; work_started_at: string | null; work_ended_at: string | null; branch_id: number | null; plate: string }>();
  if (!cur) throw notFound('ไม่พบบันทึกนี้');
  assertBranch(actor, cur.branch_id, 'ไม่พบบันทึกนี้');
  if (!cur.work_started_at) throw bad('ยังไม่ได้เริ่มการทำงาน');
  if (cur.work_ended_at) throw conflict('จบงานไปแล้ว');
  if (env.FEATURE_STORE_LOG === '1') {
    const running = await env.DB.prepare(
      `SELECT 1 AS x FROM trip_activities t JOIN store_photos p ON p.photo_date = t.activity_date AND p.vehicle_id = t.vehicle_id
        WHERE t.id = ?1 AND p.started_at IS NOT NULL AND p.ended_at IS NULL LIMIT 1`,
    ).bind(id).first();
    if (running) throw conflict('ยังมีร้านที่จับเวลาค้างอยู่');
  }
  // end time = the last thing the team saved that day (not the moment the admin presses), so hours stay true;
  // nothing saved after the start: now for today, the start itself (0 minutes) for an earlier day
  // one scalar per source (D1 refuses a long UNION: "too many terms in compound SELECT")
  const parts: string[] = [];
  if (env.FEATURE_STORE_LOG === '1') {
    parts.push(`(SELECT max(max(coalesce(p.ended_at, ''), p.taken_at, coalesce(p.cancelled_at, ''))) FROM store_photos p
                  WHERE p.photo_date = t.activity_date AND p.vehicle_id = t.vehicle_id)`,
      `(SELECT max(q.taken_at) FROM store_equipment_photos q JOIN store_photos p ON p.id = q.store_photo_id
         WHERE p.photo_date = t.activity_date AND p.vehicle_id = t.vehicle_id)`);
    if (env.FEATURE_STORE_SAFETY === '1') parts.push(`(SELECT max(w.taken_at) FROM store_safety_photos w JOIN store_photos p ON p.id = w.store_photo_id
         WHERE p.photo_date = t.activity_date AND p.vehicle_id = t.vehicle_id)`);
  }
  if (env.FEATURE_MONEY_HANDOVER === '1') parts.push('(SELECT handed_at FROM trip_money_handovers WHERE trip_activity_id = t.id)');
  if (env.FEATURE_BRANCH_ARRIVAL === '1') parts.push('(SELECT arrived_at FROM trip_branch_arrivals WHERE trip_activity_id = t.id)');
  parts.push('(SELECT recorded_at FROM trip_return_mileages WHERE trip_activity_id = t.id)');
  const last = await env.DB.prepare(
    `SELECT nullif(max('', ${parts.map((x) => `coalesce(${x}, '')`).join(', ')}), '') AS last FROM trip_activities t WHERE t.id = ?1`,
  ).bind(id).first<string | null>('last');
  const end = last && last > cur.work_started_at ? last : cur.activity_date === todayTH() ? new Date().toISOString() : cur.work_started_at;
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE trip_activities SET work_ended_at = ?2, work_ended_by = ?3, updated_by = ?3, updated_at = ${NOW_SQL}
       WHERE id = ?1 AND work_ended_at IS NULL`,
    ).bind(id, end, actor.id),
    audit(env, actor, 'update', 'trip_activities', id, { work_ended_at: end, by_admin: true }),
  ]);
  return json({ id, work_ended_at: end });
}
