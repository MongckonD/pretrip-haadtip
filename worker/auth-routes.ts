/** Login, logout, first-time setup, password change, and user administration. */
import {
  CONSENT_VERSION, IDLE_MINUTES, IP_WINDOW_MINUTES, LOCK_MINUTES, MAX_FAILED, authenticate, clearCookie, createSession, isRole,
  readCookie, requireRole, sessionCookie, throttleLogin, type Actor, type Role,
} from './auth';
import { assertBranch, branchSql, isCentral, targetBranch } from './branch';
import { HttpError, bad, conflict, json, notFound, readJson } from './http';
import { DEFAULT_PASSWORD, burnPasswordCheck, firstPasswordProblem, hashPassword, mustChangeFirst, passwordProblem, sha256Hex, verifyPassword } from './password';
import { empLabel, type Ctx, type Env } from './routes';
import { bool, optEmployeeId, str } from './validate';

const NOW_SQL = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;
const GENERIC_FAIL = 'รหัสพนักงานหรือรหัสผ่านไม่ถูกต้อง';

/** company employee code as typed at login: spaces removed, upper case; null if it cannot be one */
export function empCode(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.replace(/\s+/g, '').toUpperCase();
  return /^[A-Z0-9-]{1,20}$/.test(s) ? s : null;
}

/** id_user: a-z 0-9 . _ - (3–32), case-insensitive input. */
export function userId(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  return /^[a-z0-9._-]{3,32}$/.test(s) ? s : null;
}
function reqUserId(v: unknown): string {
  const id = userId(v);
  if (!id) throw bad('ชื่อผู้ใช้ต้องเป็นตัวอักษรอังกฤษพิมพ์เล็ก ตัวเลข หรือ . _ - ยาว 3–32 ตัว');
  return id;
}
function reqPassword(pw: unknown, id: string): string {
  const problem = passwordProblem(pw, id);
  if (problem) throw bad(problem);
  return pw as string;
}
/** a first password set by an admin: simple allowed (e.g. 123456) — a simple one must be changed at first sign-in */
function reqFirstPassword(pwIn: unknown): string {
  // left empty → the default first password (123456), changed at first sign-in
  const pw = typeof pwIn === 'string' && pwIn !== '' ? pwIn : DEFAULT_PASSWORD;
  const problem = firstPasswordProblem(pw);
  if (problem) throw bad(problem);
  return pw as string;
}

const clientIp = (req: Request) => req.headers.get('cf-connecting-ip') ?? 'local';

function audit(env: Env, actor: string | null, action: string, entity: string, id: string, detail?: unknown) {
  return env.DB.prepare(`INSERT INTO audit_log (actor, action, entity, entity_id, detail) VALUES (?1, ?2, ?3, ?4, ?5)`)
    .bind(actor, action, entity, id, detail === undefined ? null : JSON.stringify(detail));
}

const publicUser = (a: Actor) => ({
  id: a.id, display_name: a.display_name, role: a.role, employee_id: a.employee_id,
  must_change_password: a.must_change_password, consented: a.consented, has_license: a.has_license,
  // สาขา: the branch this account works in (admin: null = admin กลาง, every branch)
  branch_id: a.branch_id, central: isCentral(a),
});

/* ---------------------------------------------------------------------
 * Public endpoints (no session needed)
 * ------------------------------------------------------------------- */

/** GET /api/auth/status → { needs_setup, user } — tells the app which screen to show. */
export async function authStatus(req: Request, env: Env, exec: ExecutionContext) {
  const any = await env.DB.prepare(`SELECT EXISTS (SELECT 1 FROM users) AS has`).first<{ has: number }>();
  if (!any?.has) return json({ needs_setup: true, user: null });
  try {
    return json({ needs_setup: false, user: publicUser(await authenticate(req, env, exec)) });
  } catch (e) {
    if (e instanceof HttpError && e.status === 401) return json({ needs_setup: false, user: null });
    throw e;
  }
}

/**
 * POST /api/auth/setup — creates the first admin. Works only while there are no users at all.
 * Sign-in is by employee code, so the admin is also an employee: the code is attached to an existing
 * employee with that code, or a new employee (next EMP number) is created for it.
 */
export async function setup(req: Request, env: Env) {
  const b = await readJson(req);
  const code = empCode(b.emp_code);
  if (!code) throw bad('รหัสพนักงานใช้ได้เฉพาะตัวอักษรภาษาอังกฤษ ตัวเลข และ - (ไม่เกิน 20 ตัว)');
  const display = str(b.display_name, 'ชื่อ-นามสกุล', 100);
  if (!display) throw bad('กรอกชื่อ-นามสกุล');
  const id = accountIdFor(code);
  const pw = reqPassword(b.password, id);
  const hash = await hashPassword(pw);
  const any = await env.DB.prepare(`SELECT EXISTS (SELECT 1 FROM users) AS has`).first<{ has: number }>();
  if (any?.has) throw conflict('ระบบตั้งค่าผู้ดูแลไปแล้ว กรุณาเข้าสู่ระบบ');
  const emp = await env.DB.prepare(`SELECT id FROM employees WHERE emp_code = ?1`).bind(code).first<{ id: string }>()
    ?? { id: await nextEmployeeId(env), fresh: true };
  const stmts = [];
  if ('fresh' in emp) {
    stmts.push(env.DB.prepare(`INSERT INTO employees (id, name, emp_code, active, active_from) VALUES (?1, ?2, ?3, 1, date('now', '+7 hours'))`)
      .bind(emp.id, display, code));
  }
  stmts.push(env.DB.prepare(
    `INSERT INTO users (id, display_name, role, employee_id, password_hash, must_change_password, password_changed_at)
     SELECT ?1, ?2, 'admin', ?3, ?4, 0, ${NOW_SQL} WHERE NOT EXISTS (SELECT 1 FROM users)`,
  ).bind(id, display, emp.id, hash));
  const res = await env.DB.batch(stmts);
  if (res[res.length - 1].meta.changes !== 1) throw conflict('ระบบตั้งค่าผู้ดูแลไปแล้ว กรุณาเข้าสู่ระบบ');
  const s = await createSession(env, id, req);
  await env.DB.batch([s.stmt, audit(env, id, 'create', 'users', id, { role: 'admin', setup: true, employee_id: emp.id })]);
  return json({ user: { id, display_name: display, role: 'admin', employee_id: emp.id, must_change_password: false, consented: false, has_license: false } }, 201,
    { 'set-cookie': sessionCookie(s.token) });
}

/** internal account id made from the employee code (never typed by anyone) */
export function accountIdFor(code: string) {
  const s = code.toLowerCase();
  return /^[a-z0-9._-]{3,32}$/.test(s) ? s : `emp-${s}`.slice(0, 32);
}
async function nextEmployeeId(env: Env) {
  const r = await env.DB.prepare(
    `SELECT coalesce(max(CAST(substr(id, 4) AS INTEGER)), 0) + 1 AS n FROM employees WHERE id GLOB 'EMP[0-9]*'`,
  ).first<{ n: number }>();
  return 'EMP' + String(r?.n ?? 1).padStart(2, '0');
}

/** POST /api/auth/login */
export async function login(req: Request, env: Env) {
  await throttleLogin(env, clientIp(req));
  const b = await readJson(req);
  // Sign in ONLY with the company employee code: employees.emp_code of the employee linked to the account.
  // (The account's internal id — users.id — is never typed at login.)
  const code = empCode(b.username);
  const pw = typeof b.password === 'string' ? b.password : '';
  if (!code || !pw || pw.length > 128) {
    await burnPasswordCheck(pw.slice(0, 128));
    throw new HttpError(401, GENERIC_FAIL);
  }
  const u = await env.DB.prepare(
    `SELECT u.id, u.display_name, u.role, u.active, u.employee_id, u.password_hash, u.must_change_password, u.failed_logins, u.locked_until
     FROM employees e JOIN users u ON u.employee_id = e.id
     WHERE e.emp_code = ?1`,
  ).bind(code).first<{
    id: string; display_name: string; role: Role; active: number; employee_id: string | null;
    password_hash: string; must_change_password: number; failed_logins: number; locked_until: string | null;
  }>();
  if (!u) {
    await burnPasswordCheck(pw);
    throw new HttpError(401, GENERIC_FAIL);
  }
  const id = u.id;
  const now = Date.now();
  if (u.locked_until && Date.parse(u.locked_until) > now) {
    const mins = Math.ceil((Date.parse(u.locked_until) - now) / 60_000);
    throw new HttpError(429, `บัญชีนี้ถูกล็อกชั่วคราวเพราะใส่รหัสผ่านผิดหลายครั้ง ลองใหม่ใน ${mins} นาที หรือให้ผู้ดูแลปลดล็อก`);
  }
  if (!(await verifyPassword(pw, u.password_hash))) {
    const failed = u.failed_logins + 1;
    const lock = failed >= MAX_FAILED;
    await env.DB.prepare(`UPDATE users SET failed_logins = ?2, locked_until = ?3 WHERE id = ?1`)
      .bind(id, lock ? 0 : failed, lock ? new Date(now + LOCK_MINUTES * 60_000).toISOString() : null).run();
    if (lock) throw new HttpError(429, `ใส่รหัสผ่านผิด ${MAX_FAILED} ครั้ง บัญชีถูกล็อก ${LOCK_MINUTES} นาที`);
    throw new HttpError(401, `${GENERIC_FAIL} (เหลืออีก ${MAX_FAILED - failed} ครั้งก่อนบัญชีถูกล็อก)`);
  }
  if (u.active !== 1) throw new HttpError(403, 'บัญชีนี้ถูกปิดการใช้งาน ติดต่อผู้ดูแลระบบ');

  const s = await createSession(env, id, req);
  const onboard = await env.DB.prepare(
    `SELECT EXISTS (SELECT 1 FROM user_consents WHERE user_id = ?1 AND version = ?2) AS consented,
            EXISTS (SELECT 1 FROM driver_licenses WHERE user_id = ?1 AND replaced_at IS NULL) AS has_license`,
  ).bind(id, CONSENT_VERSION).first<{ consented: number; has_license: number }>();
  await env.DB.batch([
    env.DB.prepare(`UPDATE users SET failed_logins = 0, locked_until = NULL, last_login_at = ${NOW_SQL} WHERE id = ?1`).bind(id),
    env.DB.prepare(`DELETE FROM sessions WHERE user_id = ?1 AND (expires_at <= ?2 OR last_seen_at < ?3)`)
      .bind(id, new Date(now).toISOString(), new Date(now - IDLE_MINUTES * 60_000).toISOString()),
    s.stmt,
    audit(env, id, 'login', 'users', id),
  ]);
  return json({
    user: {
      id, display_name: u.display_name, role: u.role, employee_id: u.employee_id,
      must_change_password: u.must_change_password === 1, consented: onboard?.consented === 1,
      has_license: onboard?.has_license === 1,
    },
  }, 200, { 'set-cookie': sessionCookie(s.token) });
}

/** POST /api/auth/logout — always succeeds and clears the cookie. */
export async function logout(req: Request, env: Env) {
  const token = readCookie(req);
  if (token && token.length <= 100) {
    const hash = await sha256Hex(token);
    const row = await env.DB.prepare(`DELETE FROM sessions WHERE token_hash = ?1 RETURNING user_id`).bind(hash).first<{ user_id: string }>();
    if (row) await audit(env, row.user_id, 'logout', 'users', row.user_id).run();
  }
  return json({ ok: true }, 200, { 'set-cookie': clearCookie() });
}

/* ---------------------------------------------------------------------
 * Signed-in endpoints
 * ------------------------------------------------------------------- */

export async function getMe({ actor }: Ctx) {
  return json(publicUser(actor));
}

/** POST /api/auth/password { current_password, new_password } — also signs out the user's other devices. */
export async function changePassword({ env, actor, req }: Ctx) {
  const b = await readJson(req);
  const cur = typeof b.current_password === 'string' ? b.current_password : '';
  const row = await env.DB.prepare(`SELECT password_hash FROM users WHERE id = ?1`).bind(actor.id).first<{ password_hash: string }>();
  if (!row) throw bad('รหัสผ่านปัจจุบันไม่ถูกต้อง');
  // first sign-in with a password the admin handed out: they just typed it to sign in, so it is not asked again.
  // Any other change needs the current password.
  const firstChange = actor.must_change_password && !cur;
  if (!firstChange && !(await verifyPassword(cur, row.password_hash))) throw bad('รหัสผ่านปัจจุบันไม่ถูกต้อง');
  const pw = reqPassword(b.new_password, actor.id);
  if (firstChange ? await verifyPassword(pw, row.password_hash) : pw === cur) throw bad('รหัสผ่านใหม่ต้องไม่ซ้ำกับรหัสผ่านเดิม');
  const hash = await hashPassword(pw);
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE users SET password_hash = ?2, must_change_password = 0, password_changed_at = ${NOW_SQL} WHERE id = ?1`,
    ).bind(actor.id, hash),
    env.DB.prepare(`DELETE FROM sessions WHERE user_id = ?1 AND token_hash <> ?2`).bind(actor.id, actor.session),
    audit(env, actor.id, 'password_change', 'users', actor.id),
  ]);
  return json({ ok: true });
}

/* ---------------------------------------------------------------------
 * User administration (admin only)
 * ------------------------------------------------------------------- */

const USER_COLS = `id, display_name, employee_id, role, active, must_change_password, failed_logins,
  locked_until, last_login_at, password_changed_at, created_at`;
/**
 * สาขา of an account (alias u): an admin's own branch_id (null = admin กลาง), staff: their employee's branch.
 * Admin สาขา see and manage only accounts of their branch; admin กลาง accounts only admin กลาง.
 */
const USER_BRANCH_SQL = `(CASE WHEN u.role = 'admin' THEN u.branch_id ELSE (SELECT e.branch_id FROM employees e WHERE e.id = u.employee_id) END)`;

type URow = Record<string, unknown> & { active: number; must_change_password: number; locked_until: string | null };
const userOut = (r: URow) => ({
  ...r,
  active: r.active === 1,
  must_change_password: r.must_change_password === 1,
  locked: !!r.locked_until && Date.parse(r.locked_until) > Date.now(),
});

export async function listUsers({ env, actor }: Ctx) {
  requireRole(actor, 'admin');
  const { results } = await env.DB.prepare(
    `SELECT ${USER_COLS}, ${USER_BRANCH_SQL} AS branch_id FROM users u WHERE 1 = 1${branchSql(actor, USER_BRANCH_SQL)} ORDER BY id`,
  ).all<URow>();
  return json(results.map(userOut));
}

/**
 * Every account signs in with its employee's code, so the employee must exist, must have a code,
 * and must not already be linked to another account (one employee = one account).
 */
async function assertEmployee(env: Env, actor: Actor, id: string | null, userIdSelf: string): Promise<{ name: string; code: string; branch_id: number | null }> {
  if (!id) throw bad('ต้องผูกบัญชีกับพนักงานที่มีรหัสพนักงาน');
  const e = await env.DB.prepare(`SELECT name, emp_code, branch_id FROM employees WHERE id = ?1`).bind(id)
    .first<{ name: string; emp_code: string | null; branch_id: number | null }>();
  // สาขา: admin สาขา links only employees of their branch
  if (!e || (!isCentral(actor) && e.branch_id !== actor.branch_id)) throw bad('ไม่พบพนักงานที่เลือก');
  if (!e.emp_code) throw bad(`${e.name || 'พนักงานคนนี้'} ยังไม่มีรหัสพนักงาน ใส่รหัสในตารางพนักงานก่อน`);
  const other = await env.DB.prepare(`SELECT id FROM users WHERE employee_id = ?1 AND id <> ?2`)
    .bind(id, userIdSelf).first<{ id: string }>();
  if (other) throw conflict(`${await empLabel(env, id)} มีบัญชีอยู่แล้ว`);
  return { name: e.name, code: e.emp_code, branch_id: e.branch_id };
}

/**
 * The branch an admin account manages (users.branch_id); staff accounts always null (they follow their employee).
 * admin สาขา can only make admins of their own branch. admin กลาง: the branch sent (null = another admin กลาง);
 * not sent → the account's current branch, or for a new admin the employee's branch.
 */
async function adminBranchFor(env: Env, actor: Actor, role: Role, sent: unknown, keep: number | null): Promise<number | null> {
  if (role !== 'admin') return null;
  return targetBranch(env.DB, actor, sent, keep);
}

export async function createUser({ env, actor, req }: Ctx) {
  requireRole(actor, 'admin');
  const b = await readJson(req);
  const role = b.role ?? 'user';
  if (!isRole(role)) throw bad('สิทธิ์ต้องเป็น admin หรือ user');
  const emp = optEmployeeId(b.employee_id, 'พนักงาน');
  const e = await assertEmployee(env, actor, emp, '');
  const branch = await adminBranchFor(env, actor, role, b.branch_id, e.branch_id);
  // the account id is internal only; made from the employee code so it is unique and readable in logs
  const id = accountIdFor(e.code);
  const display = str(b.display_name, 'ชื่อที่แสดง', 100) || e.name;
  const pw = reqFirstPassword(b.password);
  const exists = await env.DB.prepare(`SELECT id FROM users WHERE id = ?1`).bind(id).first();
  if (exists) throw conflict(`มีบัญชีภายในชื่อ ${id} อยู่แล้ว`);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, display_name, role, employee_id, password_hash, must_change_password, branch_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
    ).bind(id, display, role, emp, await hashPassword(pw), mustChangeFirst(pw, id), branch),
    audit(env, actor.id, 'create', 'users', id, { role, display_name: display, employee_id: emp, ...(role === 'admin' ? { branch_id: branch } : {}) }),
  ]);
  return json({ id, emp_code: e.code }, 201);
}

/** Make sure at least one active admin กลาง (no branch) remains after a change to `target`. */
async function assertAdminRemains(env: Env, target: string) {
  const r = await env.DB.prepare(`SELECT count(*) AS n FROM users WHERE role = 'admin' AND active = 1 AND branch_id IS NULL AND id <> ?1`)
    .bind(target).first<{ n: number }>();
  if (!r?.n) throw bad('ต้องมีผู้ดูแลระบบกลาง (admin ที่ไม่ผูกสาขา) ที่ใช้งานได้อย่างน้อย 1 คน');
}

/** an account as stored, with its branch (see USER_BRANCH_SQL) */
async function userRow(env: Env, actor: Actor, id: string) {
  const cur = await env.DB.prepare(`SELECT role, active, branch_id AS admin_branch_id, employee_id, ${USER_BRANCH_SQL} AS branch_id FROM users u WHERE id = ?1`)
    .bind(id).first<{ role: Role; active: number; admin_branch_id: number | null; employee_id: string | null; branch_id: number | null }>();
  if (!cur) throw notFound('ไม่พบผู้ใช้นี้');
  assertBranch(actor, cur.branch_id, 'ไม่พบผู้ใช้นี้');
  return cur;
}

export async function updateUser({ env, actor, req, params }: Ctx) {
  requireRole(actor, 'admin');
  const id = reqUserId(decodeURIComponent(params[0]));
  const cur = await userRow(env, actor, id);
  const b = await readJson(req);
  const display = b.display_name === undefined ? undefined : str(b.display_name, 'ชื่อที่แสดง', 100);
  const role = b.role === undefined ? cur.role : b.role;
  if (!isRole(role)) throw bad('สิทธิ์ต้องเป็น admin หรือ user');
  const active = b.active === undefined ? cur.active === 1 : bool(b.active, 'สถานะใช้งาน');
  const emp = b.employee_id === undefined ? undefined : optEmployeeId(b.employee_id, 'รหัสพนักงาน');
  const e = emp !== undefined ? await assertEmployee(env, actor, emp, id) : null;
  const unlock = b.unlock === true;
  // admin's branch: kept when not sent; a staff account made admin starts in its employee's branch
  const empBranch = e ? e.branch_id : cur.role === 'admin' ? null : cur.branch_id;
  const branch = await adminBranchFor(env, actor, role, b.branch_id, cur.role === 'admin' ? cur.admin_branch_id : empBranch);

  // losing an admin กลาง: by role, by switching off, or by being tied to a branch
  const losesAdmin = cur.role === 'admin' && cur.active === 1 && cur.admin_branch_id === null && (role !== 'admin' || !active || branch !== null);
  if (id === actor.id && (role !== cur.role || !active || branch !== cur.admin_branch_id)) {
    throw bad('ไม่สามารถลดสิทธิ์ ปิดบัญชี หรือย้ายสาขาของตัวเองได้');
  }
  if (losesAdmin) await assertAdminRemains(env, id);
  const stmts = [
    env.DB.prepare(
      `UPDATE users SET
         display_name = coalesce(?2, display_name), role = ?3, active = ?4,
         employee_id = CASE WHEN ?5 = 1 THEN ?6 ELSE employee_id END,
         failed_logins = CASE WHEN ?7 = 1 THEN 0 ELSE failed_logins END,
         locked_until  = CASE WHEN ?7 = 1 THEN NULL ELSE locked_until END,
         branch_id = ?8
       WHERE id = ?1`,
    ).bind(id, display ?? null, role, active ? 1 : 0, emp === undefined ? 0 : 1, emp ?? null, unlock ? 1 : 0, branch),
    audit(env, actor.id, 'update', 'users', id, {
      display_name: display, role, active, employee_id: emp, unlock,
      ...(branch !== cur.admin_branch_id ? { branch_id: branch, from_branch_id: cur.admin_branch_id } : {}),
    }),
  ];
  // a deactivated user, or one whose role changed, is signed out everywhere
  if (!active || role !== cur.role) stmts.push(env.DB.prepare(`DELETE FROM sessions WHERE user_id = ?1`).bind(id));
  await env.DB.batch(stmts);
  return json({ ok: true });
}

/**
 * Permanently delete an account (admin only). Its sessions, consent records and driver licences (with the
 * licence photos in R2) go with it; inspection / PPE / work records stay, with "saved by" left empty.
 * Not allowed: your own account, the last active admin, or an account that has approved records.
 */
export async function deleteUser({ env, actor, params, exec }: Ctx) {
  requireRole(actor, 'admin');
  const id = reqUserId(decodeURIComponent(params[0]));
  if (id === actor.id) throw bad('ลบบัญชีของตัวเองไม่ได้');
  const cur = await userRow(env, actor, id);
  if (cur.role === 'admin' && cur.active === 1 && cur.admin_branch_id === null) await assertAdminRemains(env, id);
  const approved = await env.DB.prepare(
    `SELECT (SELECT count(*) FROM vehicle_inspections WHERE approved_by = ?1) + (SELECT count(*) FROM ppe_inspections WHERE approved_by = ?1) AS n`,
  ).bind(id).first<{ n: number }>();
  if (approved?.n) throw conflict(`บัญชี ${id} เคยอนุมัติรายการไว้ ${approved.n} รายการ จึงลบไม่ได้ · ใช้ "ปิดบัญชี" แทน`);

  const { results: photos } = await env.DB.prepare(
    `SELECT photo_r2_key AS k FROM driver_licenses WHERE user_id = ?1 AND photo_r2_key IS NOT NULL`,
  ).bind(id).all<{ k: string }>();
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM users WHERE id = ?1`).bind(id),
    audit(env, actor.id, 'delete', 'users', id, { role: cur.role }),
  ]);
  if (photos.length) exec.waitUntil(env.LICENSES.delete(photos.map((p) => p.k)));
  return json({ ok: true });
}

/** Admin sets a new password for the user (simple allowed; a simple one must be changed at the next sign-in). Their other sessions end. */
export async function resetPassword({ env, actor, req, params }: Ctx) {
  requireRole(actor, 'admin');
  const id = reqUserId(decodeURIComponent(params[0]));
  await userRow(env, actor, id);
  const b = await readJson(req);
  const pw = reqFirstPassword(b.password);
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE users SET password_hash = ?2, must_change_password = ?3, failed_logins = 0, locked_until = NULL,
         password_changed_at = ${NOW_SQL} WHERE id = ?1`,
    ).bind(id, await hashPassword(pw), mustChangeFirst(pw, id)),
    env.DB.prepare(`DELETE FROM sessions WHERE user_id = ?1 AND token_hash <> ?2`).bind(id, actor.session),
    audit(env, actor.id, 'password_reset', 'users', id),
  ]);
  return json({ ok: true });
}

/** Cron housekeeping for auth tables. */
export async function cleanupAuth(env: Env) {
  const now = new Date().toISOString();
  const idleSince = new Date(Date.now() - IDLE_MINUTES * 60_000).toISOString();
  const old = new Date(Date.now() - IP_WINDOW_MINUTES * 60_000 * 4).toISOString();
  await env.DB.batch([
    // expired, or idle past the limit (authenticate() already refuses these; this removes the rows)
    env.DB.prepare(`DELETE FROM sessions WHERE expires_at <= ?1 OR last_seen_at < ?2`).bind(now, idleSince),
    env.DB.prepare(`DELETE FROM login_throttle WHERE window_start < ?1`).bind(old),
  ]);
}
