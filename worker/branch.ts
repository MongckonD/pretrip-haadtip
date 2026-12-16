/**
 * สาขา (branches, migration 0041): who may see and change which branch's data.
 *   admin กลาง   = admin whose users.branch_id is NULL → every branch
 *   admin สาขา   = admin with users.branch_id set      → that branch only
 *   staff (user) = the branch of their employee row     → that branch only (NULL = "ยังไม่ระบุสาขา")
 * Every list adds branchSql(); every single record is checked with assertBranch() (a row of another branch is
 * "not found", so its existence is not given away).
 */
import type { Actor } from './auth';
import { bad, forbidden, notFound } from './http';

/** admin กลาง: an admin who is not tied to a branch */
export const isCentral = (a: Actor) => a.role === 'admin' && a.branch_id === null;

/** the branch this actor is limited to, or 'all' (admin กลาง) */
export const scopeOf = (a: Actor): number | null | 'all' => (isCentral(a) ? 'all' : a.branch_id);

/** a branch id read from the database, as a safe SQL literal (integers only) */
function lit(id: number): string {
  if (!Number.isSafeInteger(id)) throw new Error(`bad branch id ${id}`);
  return String(id);
}

/** ` AND <col> = n` (or `IS NULL`) for a limited actor, '' for admin กลาง */
export function branchSql(a: Actor, col: string): string {
  const s = scopeOf(a);
  if (s === 'all') return '';
  return s === null ? ` AND ${col} IS NULL` : ` AND ${col} = ${lit(s)}`;
}

/** true when a row of branch `rowBranch` is inside this actor's branch */
export function inBranch(a: Actor, rowBranch: number | null | undefined): boolean {
  const s = scopeOf(a);
  return s === 'all' || (rowBranch ?? null) === s;
}

/** a row of another branch is "not found" */
export function assertBranch(a: Actor, rowBranch: number | null | undefined, msg = 'ไม่พบข้อมูล') {
  if (!inBranch(a, rowBranch)) throw notFound(msg);
}

/** admin กลาง only (branches, moving people / vehicles between branches) */
export function requireCentral(a: Actor) {
  if (!isCentral(a)) throw forbidden('เฉพาะผู้ดูแลระบบกลางเท่านั้น');
}

/**
 * The branch an admin's create / edit lands in.
 *   admin สาขา: always their own branch; sending another one is refused
 *   admin กลาง: the branch sent (null = ยังไม่ระบุสาขา); not sent → `keep` (the row's current branch, or null for a new row)
 */
export async function targetBranch(db: D1Database, a: Actor, sent: unknown, keep: number | null): Promise<number | null> {
  if (!isCentral(a)) {
    // null / '' would mean "no branch" (= admin กลาง for an account): refused like any other branch
    if (sent !== undefined && (sent === null || sent === '' || Number(sent) !== a.branch_id)) {
      throw forbidden('เลือกได้เฉพาะสาขาของคุณ');
    }
    return a.branch_id;
  }
  if (sent === undefined) return keep;
  if (sent === null || sent === '') return null;
  const id = Number(sent);
  if (!Number.isSafeInteger(id) || id < 1) throw bad('สาขาไม่ถูกต้อง');
  const row = await db.prepare(`SELECT id FROM branches WHERE id = ?1`).bind(id).first();
  if (!row) throw bad('ไม่พบสาขาที่เลือก');
  return id;
}

/** "สาขา X" for messages */
export async function branchName(db: D1Database, id: number | null): Promise<string> {
  if (id === null) return 'ยังไม่ระบุสาขา';
  const r = await db.prepare(`SELECT name FROM branches WHERE id = ?1`).bind(id).first<{ name: string }>();
  return r ? `สาขา${r.name}` : 'สาขาอื่น';
}
