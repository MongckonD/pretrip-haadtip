/**
 * Backend: Cloudflare Worker API (/api/*) → D1 (data) + R2 (photos).
 * Same functions as api.mock.ts so pages do not care which one is active.
 * Login: id_user + password; the Worker sets an HttpOnly session cookie that the browser sends automatically.
 */
import { onStaffPage } from './staffMode';
import type { LicenseForm, LicenseInfo, LicenseRow } from './license';
import type {
  Employee, ListOpts, Master, PpeForm, PpeInspection, TripActivity, Vehicle, VehicleForm, VehicleInspection,
  StoreEquipPhoto, StoreEquipSlot, StorePhoto, StoreSafetyPhoto, StorePhotoDay, MoneyHandover, BranchArrival, ReturnMileageInfo, StoreLogDay, StoreLogReport,
} from './types';

/** admin = ทุกอย่าง · user = พนักงาน */
export type Role = 'admin' | 'user';

export interface Me {
  id: string;
  display_name: string;
  role: Role;
  employee_id: string | null;
  must_change_password: boolean;
  /** has accepted the current personal-data consent */
  consented: boolean;
  /** has a current driver licence on file */
  has_license: boolean;
  /** สาขา: admin = the branch they manage (null = admin กลาง) · staff = their employee's branch */
  branch_id?: number | null;
  /** admin กลาง (every branch) */
  central?: boolean;
  /** client only: an admin working on the staff page (โหมดพนักงาน) — role is 'user' there */
  staffMode?: boolean;
}

export interface AppUser {
  id: string;
  display_name: string;
  employee_id: string | null;
  role: Role;
  active: boolean;
  must_change_password: boolean;
  locked: boolean;
  last_login_at: string | null;
  created_at: string;
  /** สาขา: admin = the branch it manages (null = admin กลาง) · staff = its employee's branch */
  branch_id: number | null;
}

/** Fired when the server says the session is gone, so the app can show the login screen. */
export const UNAUTHORIZED_EVENT = 'pretrip:unauthorized';

/**
 * สาขา filter (admin กลาง, เฟส 3): the reads started inside withBranch(id, fn) carry x-pretrip-branch: id and the
 * Worker answers them for that branch only (worker/index.ts). null / undefined = every branch.
 * Each page passes the สาขา chosen in its own filter box. The header is set while fn runs synchronously, which is
 * when every call() builds its headers (before its first await), so parallel loads of other pages are not affected.
 */
let reqBranch: number | null = null;
export function withBranch<T>(branch: number | null | undefined, fn: () => Promise<T>): Promise<T> {
  const prev = reqBranch;
  reqBranch = branch ?? null;
  try { return fn(); } finally { reqBranch = prev; }
}

async function call<T>(method: string, path: string, body?: unknown, raw?: Blob | FormData): Promise<T> {
  const headers: Record<string, string> = { 'x-requested-with': 'pretrip' };
  if (method === 'GET' && reqBranch !== null && !onStaffPage()) headers['x-pretrip-branch'] = String(reqBranch);
  // โหมดพนักงาน: calls from the staff page run as staff for an admin linked to an employee (worker/index.ts)
  if (onStaffPage()) headers['x-pretrip-mode'] = 'staff';
  let payload: BodyInit | undefined;
  if (raw instanceof FormData) {
    payload = raw; // the browser sets the multipart content-type
  } else if (raw) {
    payload = raw;
    headers['content-type'] = raw.type || 'application/octet-stream';
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    headers['content-type'] = 'application/json';
  }
  let res: Response;
  try {
    res = await fetch(path, { method, headers, body: payload, credentials: 'same-origin' });
  } catch {
    throw new Error('เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ ตรวจสอบอินเทอร์เน็ตแล้วลองใหม่');
  }
  if (!(res.headers.get('content-type') ?? '').includes('application/json')) {
    throw new Error(`เซิร์ฟเวอร์ตอบกลับผิดพลาด (${res.status}) ลองรีเฟรชหน้าเว็บ`);
  }
  const data = await res.json().catch(() => null) as (T & { error?: string }) | null;
  if (res.status === 401 && !path.startsWith('/api/auth/')) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
  if (!res.ok) throw new Error(data?.error || `เซิร์ฟเวอร์ตอบกลับผิดพลาด (${res.status})`);
  return data as T;
}

const q = (opts: ListOpts) => {
  const p = new URLSearchParams();
  if (opts.date) p.set('date', opts.date);
  if (opts.month) p.set('month', opts.month);
  if (opts.from) p.set('from', opts.from);
  if (opts.to) p.set('to', opts.to);
  return p.toString();
};

/* ---------- login / session ---------- */
export const authStatus = () => call<{ needs_setup: boolean; user: Me | null }>('GET', '/api/auth/status');
export const login = (username: string, password: string) =>
  call<{ user: Me }>('POST', '/api/auth/login', { username, password }).then((r) => r.user);
/** first admin: signs in with this employee code from then on */
export const setupAdmin = (emp_code: string, display_name: string, password: string) =>
  call<{ user: Me }>('POST', '/api/auth/setup', { emp_code, display_name, password }).then((r) => r.user);
export async function logout() {
  await call('POST', '/api/auth/logout');
}
export async function changePassword(current_password: string, new_password: string) {
  await call('POST', '/api/auth/password', { current_password, new_password });
}

/* ---------- user administration (admin) ---------- */
export const listUsers = () => call<AppUser[]>('GET', '/api/users');
/** the account signs in with the linked employee's code; its internal id is made by the server */
/** branch_id (admin only): the branch the admin manages, null = admin กลาง; left out = the employee's branch */
export async function createUser(u: { display_name: string; role: Role; employee_id: string; password: string; branch_id?: number | null }) {
  await call('POST', '/api/users', u);
}
export async function updateUser(id: string, patch: Partial<{ display_name: string; role: Role; active: boolean; employee_id: string; unlock: boolean; branch_id: number | null }>) {
  await call('PUT', `/api/users/${encodeURIComponent(id)}`, patch);
}
export async function deleteUser(id: string) {
  await call('DELETE', `/api/users/${encodeURIComponent(id)}`);
}
export async function resetUserPassword(id: string, password: string) {
  await call('POST', `/api/users/${encodeURIComponent(id)}/reset-password`, { password });
}

/* ---------- import employees + accounts from a file (admin) ---------- */
export interface ImportRowIn { line: number; code: string; name: string; role: string; access: string; account: string; password: string; branch: string }
export interface ImportRowOut {
  line: number; code: string; name: string; role: string; access: Role;
  /** สาขา the row lands in ('' = ยังไม่ระบุสาขา) */
  branch: string;
  employee: 'new' | 'update' | 'same' | 'error'; changes: string[];
  account: 'new' | 'exists' | 'skip' | 'error'; errors: string[]; temp_password?: string;
}
export interface ImportResult {
  rows: ImportRowOut[];
  summary: { rows: number; errors: number; new_employees: number; updated_employees: number; new_accounts: number };
  chunk?: number;
}
/**
 * commit = false: check only, nothing is written.
 * branch_id: where rows with an empty "สาขา" cell go (admin กลาง; null = ยังไม่ระบุสาขา) — admin สาขา always their own
 */
export const importEmployees = (rows: ImportRowIn[], commit: boolean, branch_id?: number | null) =>
  call<ImportResult>('POST', '/api/import/employees', { rows, commit, ...(branch_id !== undefined ? { branch_id } : {}) });

export interface VehImportIn { line: number; plate: string; type: string; branch: string }
export interface VehImportOut { line: number; plate: string; type: string; branch: string; vehicle: 'new' | 'update' | 'same' | 'error'; changes: string[]; errors: string[] }
export interface VehImportResult { rows: VehImportOut[]; summary: { rows: number; errors: number; new_vehicles: number; updated_vehicles: number } }
/** vehicles (ทะเบียน · ประเภทรถ); commit = false: check only */
export const importVehicles = (rows: VehImportIn[], commit: boolean, branch_id?: number | null) =>
  call<VehImportResult>('POST', '/api/import/vehicles', { rows, commit, ...(branch_id !== undefined ? { branch_id } : {}) });

/* ---------- สาขา (admin) ---------- */
export interface BranchRow { id: number; code: string; name: string; sort_order: number; active: boolean; vehicles: number; employees: number; admins: number }
export interface BranchList { rows: BranchRow[]; unassigned: { vehicles: number; employees: number } | null }
export const listBranches = () => call<BranchList>('GET', '/api/branches');
export async function createBranch(b: { code: string; name: string }) {
  await call('POST', '/api/branches', b);
}
export async function updateBranch(id: number, patch: Partial<{ code: string; name: string; active: boolean }>) {
  await call('PUT', `/api/branches/${id}`, patch);
}
/** admin กลาง, หน้าหลัก: one row per branch for a day (branch_id null = ยังไม่ระบุสาขา) */
export interface BranchDayRow {
  branch_id: number | null; code: string; name: string;
  vehicles: number; checked: number; approved: number; pending: number; rejected: number; failed: number; ppe: number; working: number;
}
export const branchSummary = (date: string) =>
  call<{ date: string; rows: BranchDayRow[] }>('GET', `/api/admin/branch-summary?date=${encodeURIComponent(date)}`);

/* ---------- master ---------- */
export const loadMaster = () => call<Master>('GET', '/api/master');

export async function upsertEmployee(e: Employee) {
  await call('PUT', `/api/employees/${encodeURIComponent(e.id)}`, {
    name: e.name, role: e.role, active: e.active, ...(e.code !== undefined ? { code: e.code } : {}),
    // สาขา: left out = unchanged (admin สาขา: always their own)
    ...(e.branch_id !== undefined ? { branch_id: e.branch_id } : {}),
  });
}
export async function upsertVehicle(v: Partial<Vehicle> & { plate: string }) {
  await call('PUT', '/api/vehicles', {
    id: v.id ?? null, plate: v.plate, type: v.type ?? '', active: v.active ?? true,
    ...(v.branch_id !== undefined ? { branch_id: v.branch_id } : {}),
  });
}
export async function deleteVehicle(id: string) {
  await call('DELETE', `/api/vehicles/${encodeURIComponent(id)}`);
}
/** only an employee with no history and no account (the server checks) */
export async function deleteEmployee(id: string) {
  await call('DELETE', `/api/employees/${encodeURIComponent(id)}`);
}

/* ---------- vehicle inspections ---------- */
export const listVehicleInspections = (opts: ListOpts) =>
  call<VehicleInspection[]>('GET', `/api/vehicle-inspections?${q(opts)}`);

/** admin: approve a vehicle check (final — the server refuses approve=false once approved) */
export async function setVehicleApproval(id: string) {
  await call('POST', `/api/vehicle-inspections/${encodeURIComponent(id)}/approval`);
}

/** admin: reject (ไม่อนุมัติ) with a reason, or undo the rejection (reason = null) */
export async function setVehicleRejection(id: string, reason: string | null) {
  const path = `/api/vehicle-inspections/${encodeURIComponent(id)}/rejection`;
  if (reason === null) await call('DELETE', path);
  else await call('POST', path, { reason });
}

/** note + photo only for items that are ไม่ผ่าน */
export function failedDefects(f: VehicleForm) {
  return Object.fromEntries(Object.entries(f.results).filter(([, v]) => v === 2).map(([k]) => {
    const d = f.defects[Number(k)];
    return [k, { note: (d?.note ?? '').trim(), photo: d?.photo ?? null }];
  }));
}

export async function saveVehicleInspection(f: VehicleForm) {
  const r = await call<{ id: string }>('POST', '/api/vehicle-inspections', {
    id: f.id, date: f.date, time: f.time, dman: f.dman, h1: f.h1, h2: f.h2, h3: f.h3, shipment: f.shipment.trim(),
    plate: f.plate.trim(), mileage: f.mileage.trim(), note: f.note, results: f.results, photos: f.photos,
    defects: failedDefects(f),
  });
  return r.id;
}

export async function deleteVehicleInspection(r: VehicleInspection) {
  await call('DELETE', `/api/vehicle-inspections/${encodeURIComponent(r.id)}`); // server also removes its photos
}

/** Keep-alive while the user is active: any signed-in request moves the idle deadline forward. */
export async function keepAlive() {
  await call('GET', '/api/me');
}

/* ---------- consent + driver licence ---------- */
export async function acceptConsent(version: string) {
  await call('POST', '/api/consent', { version });
}
export const getMyLicense = () => call<LicenseInfo>('GET', '/api/me/license');
export async function saveMyLicense(f: LicenseForm) {
  const fd = new FormData();
  fd.set('photo', f.photo, 'license.jpg');
  fd.set('full_name', f.full_name);
  fd.set('license_no', f.license_no);
  fd.set('expiry_date', f.lifetime ? '' : f.expiry_date);
  fd.set('lifetime', f.lifetime ? '1' : '0');
  fd.set('ocr_used', f.ocr_used ? '1' : '0');
  return call<LicenseInfo>('POST', '/api/me/license', undefined, fd);
}
export const listLicenses = () => call<{ rows: LicenseRow[]; warn_days: number; today: string }>('GET', '/api/licenses');
export const licensePhotoUrl = (id: string) => `/api/licenses/${encodeURIComponent(id)}/photo`;

/* ---------- photos ---------- */
/** the server names the file: day-time taken + vehicle + photo slot (front / side … / itemNN for a failed item) */
export async function uploadPhoto(blob: Blob, date: string, plate: string, slot: string) {
  const qs = `date=${encodeURIComponent(date)}&plate=${encodeURIComponent(plate)}&slot=${encodeURIComponent(slot)}`;
  const r = await call<{ key: string }>('POST', `/api/photos?${qs}`, undefined, blob);
  return r.key;
}
export async function removePhotos(paths: string[]) {
  if (paths.length) await call('POST', '/api/photos/delete', { keys: paths });
}
/** Photos are served by the Worker after it checks the login, so the "signed" URL is just our path. */
export async function signedUrls(paths: string[]) {
  return Object.fromEntries(paths.map((p) => [p, `/api/photos/${p.split('/').map(encodeURIComponent).join('/')}`]));
}

/* ---------- ส่งมอบเงินที่สาขา (time stamp on a work day) ---------- */
const moneyPath = (tripId: string) => `/api/trip-activities/${encodeURIComponent(tripId)}/money`;
export const getMoneyHandover = async (tripId: string) => (await call<{ money: MoneyHandover | null }>('GET', moneyPath(tripId))).money;
export const stampMoneyHandover = async (tripId: string) => (await call<{ money: MoneyHandover | null }>('POST', moneyPath(tripId))).money;
export const undoMoneyHandover = async (tripId: string) => { await call('DELETE', moneyPath(tripId)); };
const arrivePath = (tripId: string) => `/api/trip-activities/${encodeURIComponent(tripId)}/arrive`;
export const getBranchArrival = async (tripId: string) => (await call<{ arrive: BranchArrival | null }>('GET', arrivePath(tripId))).arrive;
export const stampBranchArrival = async (tripId: string) => (await call<{ arrive: BranchArrival | null }>('POST', arrivePath(tripId))).arrive;
export const undoBranchArrival = async (tripId: string) => { await call('DELETE', arrivePath(tripId)); };
const mileagePath = (tripId: string) => `/api/trip-activities/${encodeURIComponent(tripId)}/return-mileage`;
export const getReturnMileage = (tripId: string) => call<ReturnMileageInfo>('GET', mileagePath(tripId));
export const saveReturnMileage = (tripId: string, mileage: number, photo?: string) =>
  call<ReturnMileageInfo>('PUT', mileagePath(tripId), { mileage, photo: photo || undefined });
/** admin ends a work day the team forgot to end (end time = now, server clock) */
export const adminEndWork = (tripId: string) =>
  call<{ id: string; work_ended_at: string }>('POST', `/api/admin/trip-activities/${encodeURIComponent(tripId)}/end`, {});

/* ---------- บันทึกเวลาร้านค้า (store-front photos of the team) ---------- */
/** the server's store row (no picture addresses yet) */
type StoreRowIn = Omit<StorePhoto, 'url' | 'equipment' | 'safety'> & {
  has_photo: boolean; equipment: Partial<Record<StoreEquipSlot, Omit<StoreEquipPhoto, 'url'>>>; safety?: Omit<StoreSafetyPhoto, 'url'>[] | null;
};
const spBase = (id: string) => `/api/store-photos/${encodeURIComponent(id)}`;
/** picture addresses carry the time of the file, so a changed photo is fetched again */
function withUrls(r: StoreRowIn): StorePhoto {
  const equipment: StorePhoto['equipment'] = {};
  for (const [slot, e] of Object.entries(r.equipment ?? {}) as [StoreEquipSlot, Omit<StoreEquipPhoto, 'url'>][]) {
    equipment[slot] = { ...e, url: `${spBase(r.id)}/equipment/${slot}?v=${encodeURIComponent(e.taken_at)}` };
  }
  const safety = r.safety ? r.safety.map((x) => ({ ...x, url: `${spBase(r.id)}/safety/${x.id}` })) : null;
  const { has_photo, ...rest } = r;
  return { ...rest, url: has_photo ? `${spBase(r.id)}/image?v=${encodeURIComponent(r.photo_replaced_at ?? r.taken_at)}` : '', equipment, safety };
}
export async function listStorePhotos(): Promise<StorePhotoDay> {
  const r = await call<Omit<StorePhotoDay, 'rows'> & { rows: StoreRowIn[] }>('GET', '/api/store-photos');
  return { ...r, rows: r.rows.map(withUrls) };
}
export const addStorePhoto = async (blob: Blob) => withUrls(await call<StoreRowIn>('POST', '/api/store-photos', undefined, blob));
export const replaceStorePhoto = async (id: string, blob: Blob) => withUrls(await call<StoreRowIn>('PUT', `${spBase(id)}/image`, undefined, blob));
export const storeTimer = async (id: string, action: 'start' | 'end' | 'resume') => withUrls(await call<StoreRowIn>('POST', `${spBase(id)}/${action}`));
export const putEquipmentPhoto = async (id: string, slot: StoreEquipSlot, blob: Blob) =>
  withUrls(await call<StoreRowIn>('PUT', `${spBase(id)}/equipment/${slot}`, undefined, blob));
/** วางกรวย + หนุนล้อ: add one photo / delete one */
export const addSafetyPhoto = async (id: string, blob: Blob) => withUrls(await call<StoreRowIn>('POST', `${spBase(id)}/safety`, undefined, blob));
export const deleteSafetyPhoto = async (id: string, photoId: string) =>
  withUrls(await call<StoreRowIn>('DELETE', `${spBase(id)}/safety/${encodeURIComponent(photoId)}`));
export const deleteEquipmentPhoto = async (id: string, slot: StoreEquipSlot) => withUrls(await call<StoreRowIn>('DELETE', `${spBase(id)}/equipment/${slot}`));
/** ประเภทร้าน + จำนวนลังที่ต้องส่ง */
export const saveStoreInfo = async (id: string, info: { store_type: string | null; cases: number | null }) =>
  withUrls(await call<StoreRowIn>('PATCH', spBase(id), info));
/** ยกเลิกร้าน with a reason (the store stays, marked cancelled) · "กดผิด" clears it */
export const cancelStore = async (id: string, reason: string, note: string) =>
  withUrls(await call<StoreRowIn>('POST', `${spBase(id)}/cancel`, { reason, note }));
export const uncancelStore = async (id: string) => withUrls(await call<StoreRowIn>('POST', `${spBase(id)}/uncancel`));
/** "ลบ" the store-front photo only: the store stays and a new front photo can be taken */
export const deleteStoreFrontPhoto = async (id: string) => withUrls(await call<StoreRowIn>('DELETE', `${spBase(id)}/image`));

/** admin home → ข้อมูลเวลาร้านค้า: work days of every vehicle in a date range (≤ 31 days) */
export async function adminStoreLog(from: string, to: string): Promise<StoreLogReport> {
  const r = await call<Omit<StoreLogReport, 'days'> & { days: (Omit<StoreLogDay, 'stores'> & { stores: StoreRowIn[] })[] }>(
    'GET', `/api/admin/store-log?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
  return { ...r, days: r.days.map((d) => ({ ...d, stores: d.stores.map(withUrls) })) };
}

/* ---------- PPE ---------- */
export const listPpeInspections = (opts: ListOpts) =>
  call<PpeInspection[]>('GET', `/api/ppe-inspections?${q(opts)}`);

export async function savePpeInspections(f: PpeForm) {
  const rows = Object.fromEntries(Object.entries(f.rows).filter(([, v]) => Object.keys(v).length));
  const r = await call<{ count: number }>('POST', '/api/ppe-inspections', {
    date: f.date, plate: f.plate.trim(), inspector: f.inspector, rows, photo: f.photo || undefined,
  });
  return r.count;
}

export async function deletePpeInspection(id: string) {
  await call('DELETE', `/api/ppe-inspections/${encodeURIComponent(id)}`);
}

/* ---------- Time activities ---------- */
export const listTripActivities = (opts: ListOpts) =>
  call<TripActivity[]>('GET', `/api/trip-activities?${q(opts)}`);


export async function deleteTripActivity(id: string) {
  await call('DELETE', `/api/trip-activities/${encodeURIComponent(id)}`);
}
/** "เริ่มการทำงาน": the server stamps the start time on today's trip of this vehicle */
export const startWork = (plate: string) =>
  call<{ id: string; work_started_at: string }>('POST', '/api/trip-activities/start', { plate: plate.trim() });
/** "เพิ่มรอบส่ง": the next round's เลข Shipment (after the last round ended) */
export const addShipment = (plate: string, shipment: string) =>
  call<{ id: string; round_no: number; shipment_no: string }>('POST', '/api/shipments', { plate: plate.trim(), shipment: shipment.trim() });
/** "จบงาน / หยุดเวลาทำงาน" */
export const endWork = (id: string) =>
  call<{ id: string; work_ended_at: string }>('POST', `/api/trip-activities/${encodeURIComponent(id)}/end`, {});

