/**
 * Time activities = the work clock of a vehicle's team for one day.
 *   POST /api/trip-activities/start      "เริ่มการทำงาน": creates today's record, start time stamped by the server
 *   POST /api/trip-activities/:id/end    "จบงาน / หยุดเวลาทำงาน": end time stamped by the server
 * 1 record = 1 round (shipment) of a vehicle on a day, tied to that day's vehicle check (vehicle + D-Man come from it).
 *   Round 1's เลข Shipment comes with the vehicle check; POST /api/shipments { plate, shipment } adds the next round
 *   once the last round has ended ("จบงาน"). "เริ่มการทำงาน" starts the newest round that has not started yet.
 * "จบงาน" is refused while a store timer (บันทึกเวลาร้านค้า) still runs.
 */
import { requireRole, requireStaff } from './auth';
import { assertBranch, branchSql } from './branch';
import { bad, conflict, json, notFound, readJson } from './http';
import { NOW_SQL, assertMyCheck, audit, dateFilter, findVehicleByPlate, type CheckOwner, type Ctx } from './routes';
import { plate, shipmentNo, todayTH } from './validate';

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
    round_no: r.round_no ?? 1, shipment_no: r.shipment_no ?? null,
    created_by: r.created_by, updated_by: r.updated_by, created_at: r.created_at, updated_at: r.updated_at,
  };
}

export async function listTripActivities({ env, url, actor }: Ctx) {
  const f = dateFilter(url);
  const where = f.sql.replace('inspect_date', 'activity_date') + branchSql(actor, 'branch_id');
  const { results } = await env.DB.prepare(
    `SELECT * FROM v_trip_activity_summary WHERE ${where} ORDER BY activity_date, work_started_at, plate, round_no`,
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
  // the newest round of today's check: start it if it has not started yet
  const [last, ship] = await env.DB.batch([
    env.DB.prepare(`SELECT round_no, work_ended_at FROM trip_activities WHERE activity_date = ?1 AND vehicle_id = ?2 ORDER BY round_no DESC LIMIT 1`)
      .bind(date, vehicle.id),
    env.DB.prepare(`SELECT id, round_no, shipment_no FROM shipments WHERE vehicle_inspection_id = ?1 ORDER BY round_no DESC LIMIT 1`).bind(vi.id),
  ]);
  const lastTrip = last.results[0] as { round_no: number; work_ended_at: string | null } | undefined;
  const s = ship.results[0] as { id: string; round_no: number; shipment_no: string } | undefined;
  const round = (lastTrip?.round_no ?? 0) + 1;
  if (lastTrip && !lastTrip.work_ended_at) throw conflict(`รถ ${vehicle.plate} กำลังทำงานรอบที่ ${lastTrip.round_no} อยู่`);
  // a round needs its เลข Shipment (a check saved before shipments existed may start round 1 without one)
  if (s ? s.round_no < round : round > 1) throw conflict(`รถ ${vehicle.plate} จบงานรอบที่ ${round - 1} แล้ว · เพิ่มเลข Shipment รอบใหม่ที่หน้าตรวจรถก่อน`);
  const shipmentId = s && s.round_no === round ? s.id : null;

  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO trip_activities (id, activity_date, vehicle_id, dman_id, vehicle_inspection_id,
         created_by, updated_by, work_started_at, work_started_by, branch_id, round_no, shipment_id)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7, ?6, (SELECT branch_id FROM vehicles WHERE id = ?3), ?8, ?9)`,
    ).bind(id, date, vehicle.id, vi.dman_id, vi.id, actor.id, now, round, shipmentId),
    audit(env, actor, 'create', 'trip_activities', id, { date, plate: vehicle.plate, round, shipment: s?.shipment_no, work_started_at: now }),
  ]);
  return json({ id, round_no: round, work_started_at: now });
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
      `SELECT (SELECT count(*) FROM store_photos x WHERE x.trip_activity_id = p.trip_activity_id AND x.taken_at <= p.taken_at) AS n
         FROM store_photos p
        WHERE p.trip_activity_id = ?1 AND p.started_at IS NOT NULL AND p.ended_at IS NULL LIMIT 1`,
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
      `SELECT 1 AS x FROM store_photos p
        WHERE p.trip_activity_id = ?1 AND p.started_at IS NOT NULL AND p.ended_at IS NULL LIMIT 1`,
    ).bind(id).first();
    if (running) throw conflict('ยังมีร้านที่จับเวลาค้างอยู่');
  }
  // end time = the last thing the team saved that day (not the moment the admin presses), so hours stay true;
  // nothing saved after the start: now for today, the start itself (0 minutes) for an earlier day
  // one scalar per source (D1 refuses a long UNION: "too many terms in compound SELECT")
  const parts: string[] = [];
  if (env.FEATURE_STORE_LOG === '1') {
    parts.push(`(SELECT max(max(coalesce(p.ended_at, ''), p.taken_at, coalesce(p.cancelled_at, ''))) FROM store_photos p
                  WHERE p.trip_activity_id = t.id)`,
      `(SELECT max(q.taken_at) FROM store_equipment_photos q JOIN store_photos p ON p.id = q.store_photo_id
         WHERE p.trip_activity_id = t.id)`);
    if (env.FEATURE_STORE_SAFETY === '1') parts.push(`(SELECT max(w.taken_at) FROM store_safety_photos w JOIN store_photos p ON p.id = w.store_photo_id
         WHERE p.trip_activity_id = t.id)`);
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

/**
 * POST /api/shipments { plate, shipment } — "เพิ่มรอบส่ง": the next round's เลข Shipment for today's check of this vehicle.
 * Only the vehicle's team; only once the last round has ended ("จบงาน"); the number is digits only and never used before.
 */
export async function addShipment({ env, actor, req }: Ctx) {
  requireStaff(actor);
  const b = await readJson(req);
  const p = plate(b.plate);
  const no = shipmentNo(b.shipment);
  const date = todayTH();
  const vehicle = await findVehicleByPlate(env, p);
  if (!vehicle) throw bad(`ยังไม่ได้ลงทะเบียนรถ ${p}`);
  const vi = await env.DB.prepare(
    `SELECT vi.id, vi.created_by, vi.dman_id, vi.helper1_id, vi.helper2_id, vi.helper3_id,
            (SELECT max(round_no) FROM shipments WHERE vehicle_inspection_id = vi.id) AS ship_round,
            (SELECT json_object('round', round_no, 'ended', work_ended_at) FROM trip_activities
              WHERE activity_date = vi.inspect_date AND vehicle_id = vi.vehicle_id ORDER BY round_no DESC LIMIT 1) AS last
       FROM vehicle_inspections vi WHERE vi.inspect_date = ?1 AND vi.vehicle_id = ?2`,
  ).bind(date, vehicle.id).first<CheckOwner & { id: string; ship_round: number | null; last: string | null }>();
  if (!vi) throw bad(`ยังไม่ได้ตรวจรถทะเบียน ${vehicle.plate} วันนี้`);
  assertMyCheck(actor, vi, vehicle.plate);
  const last = vi.last ? (JSON.parse(vi.last) as { round: number; ended: string | null }) : null;
  const shipRound = vi.ship_round ?? 0;
  if (!last || last.round < shipRound) throw conflict(`ยังไม่ได้เริ่มงานรอบที่ ${shipRound || 1}`);
  if (!last.ended) throw conflict(`จบงานรอบที่ ${last.round} ก่อน แล้วค่อยเพิ่มรอบใหม่`);
  const round = last.round + 1;
  if (round > 9) throw conflict('เพิ่มได้ไม่เกิน 9 รอบต่อวัน');
  const taken = await env.DB.prepare(
    `SELECT s.ship_date, v.plate FROM shipments s JOIN vehicles v ON v.id = s.vehicle_id WHERE s.shipment_no = ?1`,
  ).bind(no).first<{ ship_date: string; plate: string }>();
  if (taken) throw conflict(`เลข Shipment ${no} ถูกใช้แล้ว (รถ ${taken.plate} วันที่ ${taken.ship_date})`);
  // a check saved before shipments existed has no round-1 number: it must be entered first (send the check again)
  if (shipRound < last.round) throw conflict('ใบตรวจรถนี้ยังไม่มีเลข Shipment รอบที่ 1 · ส่งใบตรวจรถอีกครั้งพร้อมเลข Shipment ก่อน');
  const id = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO shipments (id, ship_date, vehicle_id, vehicle_inspection_id, round_no, shipment_no, created_by, updated_by, branch_id)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, (SELECT branch_id FROM vehicles WHERE id = ?3))`,
    ).bind(id, date, vehicle.id, vi.id, round, no, actor.id),
    audit(env, actor, 'create', 'shipments', id, { date, plate: vehicle.plate, round, shipment: no }),
  ]);
  return json({ id, round_no: round, shipment_no: no }, 201);
}
