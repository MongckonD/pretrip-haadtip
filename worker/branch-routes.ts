/**
 * สาขา (migration 0041) — the list of branches.
 *   GET  /api/branches        admin: the branches they may see (admin กลาง: all · admin สาขา: their own)
 *   POST /api/branches        admin กลาง: add a branch { code, name }
 *   PUT  /api/branches/:id    admin กลาง: change { code?, name?, active? } (e.g. the real branch number)
 * Rows link to a branch by id, so changing its code or name never breaks anything.
 */
import { requireRole } from './auth';
import { branchSql, isCentral, requireCentral } from './branch';
import { bad, json, notFound, readJson } from './http';
import { audit, type Ctx } from './routes';
import { bool, reqDate, str, todayTH } from './validate';

const code = (v: unknown) => {
  const c = str(v, 'รหัสสาขา', 20).toUpperCase().replace(/\s+/g, '');
  if (!/^[A-Z0-9-]{1,20}$/.test(c)) throw bad('รหัสสาขาใช้ได้เฉพาะตัวอักษรภาษาอังกฤษ ตัวเลข และ - (ไม่เกิน 20 ตัว)');
  return c;
};
const name = (v: unknown) => {
  const n = str(v, 'ชื่อสาขา', 60).replace(/\s+/g, ' ');
  if (!n) throw bad('ใส่ชื่อสาขา');
  return n;
};

/**
 * Branches with how many vehicles, employees and admins each has (switched-on ones; Settings → สาขา).
 * One grouped read per table (not one per branch), so the cost stays at about one row per vehicle / employee / account.
 * `unassigned` = rows still without a branch (admin กลาง only).
 */
export async function listBranches({ env, actor }: Ctx) {
  requireRole(actor, 'admin');
  type N = { branch_id: number | null; n: number };
  const [brs, vs, es, us] = await env.DB.batch([
    env.DB.prepare(`SELECT id, code, name, sort_order, active FROM branches WHERE 1 = 1${branchSql(actor, 'id')} ORDER BY sort_order, id`),
    env.DB.prepare(`SELECT branch_id, count(*) AS n FROM vehicles WHERE active = 1${branchSql(actor, 'branch_id')} GROUP BY branch_id`),
    env.DB.prepare(`SELECT branch_id, count(*) AS n FROM employees WHERE active = 1 AND hidden = 0${branchSql(actor, 'branch_id')} GROUP BY branch_id`),
    env.DB.prepare(`SELECT branch_id, count(*) AS n FROM users WHERE role = 'admin' AND active = 1${branchSql(actor, 'branch_id')} GROUP BY branch_id`),
  ]);
  const count = (rows: unknown[], id: number | null) => (rows as N[]).find((r) => r.branch_id === id)?.n ?? 0;
  const rows = (brs.results as { id: number; code: string; name: string; sort_order: number; active: number }[]).map((r) => ({
    ...r, active: r.active === 1,
    vehicles: count(vs.results, r.id), employees: count(es.results, r.id), admins: count(us.results, r.id),
  }));
  return json({
    rows,
    unassigned: isCentral(actor) ? { vehicles: count(vs.results, null), employees: count(es.results, null) } : null,
  });
}

export async function createBranch({ env, actor, req }: Ctx) {
  requireCentral(actor);
  const b = await readJson(req);
  const c = code(b.code);
  const n = name(b.name);
  const row = await env.DB.prepare(
    `INSERT INTO branches (code, name, sort_order) VALUES (?1, ?2, (SELECT coalesce(max(sort_order), 0) + 1 FROM branches)) RETURNING id`,
  ).bind(c, n).first<{ id: number }>();
  await audit(env, actor, 'create', 'branches', String(row!.id), { code: c, name: n }).run();
  return json({ id: row!.id }, 201);
}

export async function updateBranch({ env, actor, req, params }: Ctx) {
  requireCentral(actor);
  const id = Number(params[0]);
  if (!Number.isSafeInteger(id) || id < 1) throw notFound('ไม่พบสาขานี้');
  const cur = await env.DB.prepare(`SELECT code, name, active FROM branches WHERE id = ?1`).bind(id)
    .first<{ code: string; name: string; active: number }>();
  if (!cur) throw notFound('ไม่พบสาขานี้');
  const b = await readJson(req);
  const c = b.code === undefined ? cur.code : code(b.code);
  const n = b.name === undefined ? cur.name : name(b.name);
  const active = b.active === undefined ? cur.active === 1 : bool(b.active, 'สถานะใช้งาน');
  await env.DB.batch([
    env.DB.prepare(`UPDATE branches SET code = ?2, name = ?3, active = ?4 WHERE id = ?1`).bind(id, c, n, active ? 1 : 0),
    audit(env, actor, 'update', 'branches', String(id), { code: c, name: n, active, before: { code: cur.code, name: cur.name, active: cur.active === 1 } }),
  ]);
  return json({ ok: true });
}

/**
 * GET /api/admin/branch-summary?date=YYYY-MM-DD — admin กลาง, หน้าหลัก: one row per branch for that day.
 * Grouped reads by day (indexes on the date), so the cost follows the day's records, not the whole history.
 *   vehicles = switched-on vehicles · checked / approved / pending / rejected = vehicle checks · failed = checks with
 *   an item ไม่ผ่าน (or declared ไม่ผ่าน) · ppe = PPE rows (people) · working = work days started
 * Rows of no branch come back with branch_id null (only when there are any).
 */
export async function branchSummary({ env, actor, url }: Ctx) {
  requireCentral(actor);
  const date = url.searchParams.get('date') ? reqDate(url.searchParams.get('date')) : todayTH();
  type R = { branch_id: number | null } & Record<string, number>;
  const [brs, vs, vi, ppe, trips] = await env.DB.batch([
    env.DB.prepare(`SELECT id, code, name, active FROM branches ORDER BY sort_order, id`),
    env.DB.prepare(`SELECT branch_id, count(*) AS vehicles FROM vehicles WHERE active = 1 GROUP BY branch_id`),
    env.DB.prepare(
      `SELECT branch_id, count(*) AS checked,
              sum(approved_at IS NOT NULL) AS approved,
              sum(approved_at IS NULL AND rejected_at IS NULL) AS pending,
              sum(rejected_at IS NOT NULL) AS rejected,
              sum(declared_result = 2 OR EXISTS (SELECT 1 FROM vehicle_inspection_results r WHERE r.inspection_id = vi.id AND r.result = 2)) AS failed
       FROM vehicle_inspections vi WHERE inspect_date = ?1 GROUP BY branch_id`,
    ).bind(date),
    env.DB.prepare(`SELECT branch_id, count(*) AS ppe FROM ppe_inspections WHERE inspect_date = ?1 GROUP BY branch_id`).bind(date),
    env.DB.prepare(`SELECT branch_id, count(DISTINCT vehicle_id) AS working FROM trip_activities WHERE activity_date = ?1 AND work_started_at IS NOT NULL GROUP BY branch_id`).bind(date),
  ]);
  const by = (res: { results: unknown[] }, id: number | null) => (res.results as R[]).find((r) => r.branch_id === id) ?? ({} as Partial<R>);
  const row = (id: number | null) => {
    const v = by(vs, id), c = by(vi, id), p = by(ppe, id), t = by(trips, id);
    return {
      vehicles: v.vehicles ?? 0, checked: c.checked ?? 0, approved: c.approved ?? 0, pending: c.pending ?? 0,
      rejected: c.rejected ?? 0, failed: c.failed ?? 0, ppe: p.ppe ?? 0, working: t.working ?? 0,
    };
  };
  const rows = (brs.results as { id: number; code: string; name: string; active: number }[])
    .filter((b) => b.active === 1 || Object.values(row(b.id)).some((n) => n > 0))
    .map((b) => ({ branch_id: b.id, code: b.code, name: b.name, ...row(b.id) }));
  const none = row(null);
  if (Object.values(none).some((n) => n > 0)) rows.push({ branch_id: null as unknown as number, code: '', name: 'ยังไม่ระบุสาขา', ...none });
  return json({ date, rows });
}
