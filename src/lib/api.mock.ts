/**
 * Test-mode implementation: data lives in this browser (rows in localStorage, photos in IndexedDB).
 * The future Cloudflare backend (api.cloudflare.ts → Worker → D1/R2, see cloudflare/) must expose
 * the same functions so the UI does not change when the real backend is switched on.
 */
import { failedDefects } from './api.cloudflare';
import type {
  ListOpts, Defect, Employee, Master, PpeForm, PpeInspection, PpeResult, Vehicle, VehicleForm, VehicleInspection, VehResult, TripActivity,
  StoreCancelReason, StoreEquipPhoto, StoreEquipSlot, StorePhoto, StorePhotoDay, MoneyHandover, BranchArrival, ReturnMileageInfo, StoreLogDay, StoreLogReport,
} from './types';
import { licenseStatus, type DriverLicense, type LicenseForm, type LicenseInfo, type LicenseRow } from './license';
import { CHECK_ITEMS, PHOTO_SLOTS, PPE_ITEMS, ROLES } from './seed';
import { monthRange, pad2, photoStatus, today } from './utils';
import { FEATURES } from './features';

/* ---------- row shapes (= the tables) ---------- */
interface VehRow {
  id: string; inspect_date: string; inspect_time: string | null; dman_id: string;
  helper1_id: string | null; helper2_id: string | null; helper3_id?: string | null; plate: string; mileage: number | null; note: string;
  results: Record<string, VehResult>; photos: Record<string, string>;
  defects?: Record<string, Defect>;
  approved_at?: string | null; approved_by?: string | null;
  rejected_at?: string | null; rejected_by?: string | null; reject_reason?: string;
}
interface PpeRow {
  id: string; inspect_date: string; employee_id: string; inspector_id: string; plate: string;
  results: Record<string, PpeResult>;
}
interface TripRow {
  id: string; activity_date: string; vehicle_id: string; dman_id: string;
  work_started_at: string; work_ended_at?: string | null;
}
interface Db { employees: Employee[]; vehicles: Vehicle[]; veh: VehRow[]; ppe: PpeRow[]; trips: TripRow[] }

const KEY = 'pretrip-mock-v3';
/** test employee code from the internal id: EMP07 → 690007 (test mode only; the real codes are typed in Settings) */
const testCode = (id: string) => `69${String(Number(id.replace(/\D/g, '')) || 0).padStart(4, '0')}`;
let mem: Db | null = null;

function load(): Db {
  if (mem) return mem;
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      mem = JSON.parse(raw) as Db;
      mem.trips ??= []; // saved by a version before Time activities
      // saved before employee codes: give each a test code (EMP07 → 690007) so nothing shows the internal id
      for (const e of mem.employees) e.code ||= testCode(e.id);
      return mem;
    }
    // drop data saved by older demo versions
    Object.keys(localStorage).filter((k) => k.startsWith('pretrip-mock-') && k !== KEY).forEach((k) => localStorage.removeItem(k));
  } catch { /* storage unavailable or corrupt: fall through to demo data */ }
  mem = demoData();
  persist();
  return mem;
}
function persist() {
  try { localStorage.setItem(KEY, JSON.stringify(mem)); } catch { /* keep in memory only */ }
}
const tick = () => new Promise((r) => setTimeout(r, 120)); // feel like a network call
const uuid = () => crypto.randomUUID();

/* ---------- demo data ---------- */
function demoData(): Db {
  const names: [string, string][] = [
    ['สมชาย ใจดี', 'D-Man'], ['วิชัย แสงทอง', 'D-Man'], ['ประสิทธิ์ มั่นคง', 'Helper'],
    ['อนุชา ศรีสุข', 'Helper'], ['สุริยา บุญมา', 'Helper'], ['ธนพล รุ่งเรือง', 'D-Man'],
  ];
  const employees = names.map(([name, role], i) => ({ id: `EMP${pad2(i + 1)}`, name, role, active: true, code: testCode(`EMP${pad2(i + 1)}`) }));
  const vehicles = [['1กก 1234', '6 ล้อ'], ['2ขข 5678', '4 ล้อ'], ['3คค 9012', '6 ล้อ']]
    .map(([plate, type]) => ({ id: uuid(), plate, type, active: true }));

  // deterministic pseudo-random so the demo looks the same every reset
  let seed = 54;
  const rnd = () => ((seed = (seed * 9301 + 49297) % 233280) / 233280);

  const veh: VehRow[] = [];
  const ppe: PpeRow[] = [];
  // whole previous month + this month up to yesterday (today is left empty for the tester)
  const t = new Date(today() + 'T00:00:00');
  const start = new Date(t.getFullYear(), t.getMonth() - 1, 1);
  const crews = [['EMP01', 'EMP03'], ['EMP02', 'EMP04'], ['EMP06', 'EMP05']];
  for (const day = start; day < t; day.setDate(day.getDate() + 1)) {
    if (day.getDay() === 0) continue; // no Sunday runs
    const date = day.toLocaleDateString('sv-SE');
    const d = Math.round((day.getTime() - start.getTime()) / 86_400_000); // keeps mileage rising across months
    vehicles.forEach((v, i) => {
      const [dman, helper] = crews[i];
      const results: Record<string, VehResult> = {};
      CHECK_ITEMS.forEach((it) => {
        const r = rnd();
        results[it.item_no] = r < 0.008 ? 2 : it.item_no === 23 && r < 0.2 ? 3 : 1;
      });
      veh.push({
        id: uuid(), inspect_date: date, inspect_time: `07:${pad2(10 + i * 7)}:00`, dman_id: dman, helper1_id: helper,
        helper2_id: null, plate: v.plate, mileage: 40000 + i * 15000 + d * 120, note: '', results, photos: {},
      });
      for (const emp of [dman, helper]) {
        const pr: Record<string, PpeResult> = {};
        PPE_ITEMS.forEach((p) => { pr[p.code] = rnd() < 0.06 ? 2 : 1; });
        ppe.push({ id: uuid(), inspect_date: date, employee_id: emp, inspector_id: dman, plate: v.plate, results: pr });
      }
    });
  }
  veh.filter((r) => Object.values(r.results).includes(2)).forEach((r) => { r.note = 'แจ้งช่างแล้ว'; });
  // a few demo trips for the last days so the Time activities list is not empty
  const trips: TripRow[] = [];
  veh.slice(-9).forEach((r, i) => {
    const v = vehicles.find((x) => x.plate === r.plate)!;
    trips.push({
      id: uuid(), activity_date: r.inspect_date, work_started_at: `${r.inspect_date}T00:${pad2(30 + (i % 3) * 5)}:00.000Z`,
      vehicle_id: v.id, dman_id: r.dman_id,
    });
  });
  return { employees, vehicles, veh, ppe, trips };
}

/** Wipe test data (rows + photos) and start again from the demo set. */
export async function resetDemo(empty = false) {
  mem = empty
    ? { ...demoData(), veh: [], ppe: [], trips: [] }
    : demoData();
  persist();
  await idb('readwrite', (s) => s.clear()).catch(() => {});
  urlCache.forEach((u) => URL.revokeObjectURL(u));
  urlCache.clear();
}

/* ---------- "views" ---------- */
function vehSummary(r: VehRow): VehicleInspection {
  const vals = Object.values(r.results);
  const fail = vals.filter((v) => v === 2).length;
  const photoCount = Object.keys(r.photos).length;
  return {
    ...r, month: r.inspect_date.slice(0, 7),
    pass_count: vals.filter((v) => v === 1).length, fail_count: fail,
    na_count: vals.filter((v) => v === 3).length, filled_count: vals.length, photo_count: photoCount,
    overall_result: vals.length ? (fail ? 2 : 1) : null,
    photo_status: photoStatus(photoCount, PHOTO_SLOTS.length),
  };
}
function ppeSummary(r: PpeRow): PpeInspection {
  const vals = Object.values(r.results);
  const missing = vals.filter((v) => v === 2).length;
  const required = PPE_ITEMS.filter((p) => p.active).length;
  return {
    ...r, month: r.inspect_date.slice(0, 7),
    have_count: vals.filter((v) => v === 1).length, missing_count: missing, filled_count: vals.length,
    status: vals.length < required ? 'ไม่ครบ' : missing ? 'อุปกรณ์ไม่ครบ' : 'ครบ',
  };
}
function inRange(date: string, opts: ListOpts) {
  if (opts.date && date !== opts.date) return false;
  if (opts.from && date < opts.from) return false;
  if (opts.to && date > opts.to) return false;
  if (opts.month) {
    const { from, to } = monthRange(opts.month);
    if (date < from || date > to) return false;
  }
  return true;
}

/* ---------- master ---------- */
export async function loadMaster(): Promise<Master> {
  await tick();
  const db = load();
  return {
    employees: [...db.employees].sort((a, b) => a.id.localeCompare(b.id)),
    vehicles: [...db.vehicles].sort((a, b) => a.plate.localeCompare(b.plate)),
    checkItems: CHECK_ITEMS, ppeItems: PPE_ITEMS, photoSlots: PHOTO_SLOTS, roles: ROLES,
  };
}

export async function upsertEmployee(e: Employee) {
  const db = load();
  const code = (e.code ?? '').toUpperCase().replace(/\s+/g, '');
  if (code && !/^[A-Z0-9-]{1,20}$/.test(code)) throw new Error('รหัสพนักงานใช้ได้เฉพาะตัวอักษรภาษาอังกฤษ ตัวเลข และ - (ไม่เกิน 20 ตัว)');
  const owner = code && db.employees.find((x) => x.id !== e.id && (x.code ?? '') === code);
  if (owner) throw new Error(`รหัสพนักงาน ${code} ใช้กับ ${owner.id} แล้ว`);
  e = { ...e, code };
  const i = db.employees.findIndex((x) => x.id === e.id);
  if (i >= 0) db.employees[i] = { ...e }; else db.employees.push({ ...e });
  persist();
}
export async function upsertVehicle(v: Partial<Vehicle> & { plate: string }) {
  const db = load();
  const clash = db.vehicles.find((x) => x.plate === v.plate && x.id !== v.id);
  if (clash) throw new Error(`ทะเบียน ${v.plate} มีอยู่แล้ว`);
  const i = v.id ? db.vehicles.findIndex((x) => x.id === v.id) : -1;
  if (i >= 0) db.vehicles[i] = { ...db.vehicles[i], ...v };
  else db.vehicles.push({ id: uuid(), type: '', active: true, ...v });
  persist();
}
export async function deleteVehicle(id: string) {
  const db = load();
  db.vehicles = db.vehicles.filter((v) => v.id !== id);
  persist();
}
/** same rule as the Worker: only an employee with no history can be deleted */
export async function deleteEmployee(id: string) {
  const db = load();
  const used = db.veh.some((r) => [r.dman_id, r.helper1_id, r.helper2_id, r.helper3_id].includes(id))
    || db.ppe.some((r) => r.employee_id === id || r.inspector_id === id)
    || db.trips.some((r) => r.dman_id === id);
  if (used) throw new Error('ลบไม่ได้ — มีประวัติการตรวจรถ / PPE / เวลาทำงานแล้ว ให้ปิดสถานะเป็น "ปิดอยู่" แทน');
  db.employees = db.employees.filter((e) => e.id !== id);
  persist();
}

/* ---------- vehicle inspections ---------- */
export async function listVehicleInspections(opts: ListOpts) {
  await tick();
  const db = load();
  return db.veh
    .filter((r) => inRange(r.inspect_date, opts))
    .sort((a, b) => (a.inspect_date + (a.inspect_time ?? '')).localeCompare(b.inspect_date + (b.inspect_time ?? '')))
    .map((r) => {
      const crew = [r.dman_id, r.helper1_id, r.helper2_id, r.helper3_id].filter(Boolean);
      const base = vehSummary(r);
      const out = FEATURES.ppeFirst
        ? { ...base, ppe_done: crew.every((e) => db.ppe.some((p) => p.inspect_date === r.inspect_date && p.employee_id === e)) }
        : base;
      if (!FEATURES.returnMileage) return out;
      const vid = db.vehicles.find((v) => v.plate === r.plate)?.id;
      const t = db.trips.find((x) => x.activity_date === r.inspect_date && x.vehicle_id === vid);
      return { ...out, trip: t ? { id: t.id, work_started_at: t.work_started_at ?? null, work_ended_at: t.work_ended_at ?? null } : null,
        ret: t ? rmInfo(t.id).ret : null };
    });
}

/** admin: approve / undo approval (test mode: approver is "admin") */
export async function setVehicleApproval(id: string) {
  await tick();
  const db = load();
  const r = db.veh.find((x) => x.id === id);
  if (!r) throw new Error('ไม่พบบันทึกนี้');
  if (r.approved_at) return;
  r.approved_at = new Date().toISOString();
  r.approved_by = 'admin';
  r.rejected_at = null; r.rejected_by = null; r.reject_reason = '';
  persist();
}

/** admin: ไม่อนุมัติ with a reason, or undo (reason = null) */
export async function setVehicleRejection(id: string, reason: string | null) {
  await tick();
  const db = load();
  const r = db.veh.find((x) => x.id === id);
  if (!r) throw new Error('ไม่พบบันทึกนี้');
  if (reason !== null && !reason.trim()) throw new Error('ระบุเหตุผลที่ไม่อนุมัติ');
  if (r.approved_at) throw new Error('อนุมัติแล้ว เปลี่ยนเป็นไม่อนุมัติไม่ได้');
  r.rejected_at = reason === null ? null : new Date().toISOString();
  r.rejected_by = reason === null ? null : 'admin';
  r.reject_reason = reason?.trim() ?? '';
  persist();
}

export async function saveVehicleInspection(f: VehicleForm) {
  await tick();
  const db = load();
  const row: Omit<VehRow, 'id'> = {
    inspect_date: f.date, inspect_time: f.time ? `${f.time}:00` : null, dman_id: f.dman,
    helper1_id: f.h1 || null, helper2_id: f.h2 || null, helper3_id: f.h3 || null, plate: f.plate.trim(),
    mileage: f.mileage.trim() ? Number(f.mileage) : null, note: f.note,
    results: Object.fromEntries(Object.entries(f.results).map(([k, v]) => [k, v])), photos: { ...f.photos },
    defects: failedDefects(f),
  };
  // same rules as the API: the mileage every time, every active item answered
  if (row.mileage === null) throw new Error('กรอกเลขไมล์ก่อนส่ง');
  const missingItems = CHECK_ITEMS.filter((it) => it.active && row.results[String(it.item_no)] === undefined);
  if (missingItems.length) throw new Error(`ตรวจให้ครบทุกข้อก่อนส่ง — ยังไม่ได้ตรวจ ${missingItems.length} ข้อ`);
  // same rule as the API: an item marked ไม่ผ่าน needs a note
  const noNote = Object.entries(row.defects ?? {}).find(([, d]) => !d.note);
  if (noNote) throw new Error(`ระบุหมายเหตุของข้อ ${noNote[0]} ที่ไม่ผ่าน`);
  // same rule as the vehicle_inspections_crew_distinct check
  const crew = [row.dman_id, row.helper1_id, row.helper2_id, row.helper3_id].filter(Boolean);
  if (new Set(crew).size !== crew.length) {
    throw new Error('new row violates check constraint "vehicle_inspections_crew_distinct"');
  }
  // same rule as the unique (inspect_date, plate) constraint
  const clash = db.veh.find((r) => r.inspect_date === row.inspect_date && r.plate === row.plate && r.id !== f.id);
  let target = f.id ? db.veh.find((r) => r.id === f.id) : undefined;
  if (target && clash) throw new Error('duplicate key value violates unique constraint "vehicle_inspections_day_plate_uq"');
  target ??= clash;
  if (target?.approved_at) throw new Error('รายการนี้หัวหน้าอนุมัติแล้ว แก้ไขไม่ได้');
  // same as the server: re-sending clears a ไม่อนุมัติ (back to รออนุมัติ)
  if (target) Object.assign(target, row, { rejected_at: null, rejected_by: null, reject_reason: '' });
  else db.veh.push((target = { id: uuid(), ...row }));
  persist();
  return target.id;
}

export async function deleteVehicleInspection(r: VehicleInspection) {
  const db = load();
  db.veh = db.veh.filter((x) => x.id !== r.id);
  persist();
  await removePhotos(Object.values(r.photos ?? {}));
}

/* ---------- photos (IndexedDB) ---------- */
function idb<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('pretrip-mock', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('photos');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('photos', mode);
      const req = fn(tx.objectStore('photos'));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      tx.oncomplete = () => open.result.close();
    };
  });
}
const urlCache = new Map<string, string>();

/** same file name as the Worker: 2026-11/2026-11-25/ผข4600/20261125-0812_ผข4600_front_a1b2c3.jpg */
export async function uploadPhoto(blob: Blob, _date: string, plate: string, slot: string) {
  const p = plate.replace(/[^0-9A-Za-z\u0E00-\u0E7F-]/g, '').slice(0, 20);
  if (!p) throw new Error('เลือกทะเบียนรถก่อนถ่ายรูป');
  const now = new Date(Date.now() + 7 * 3_600_000).toISOString();
  const day = now.slice(0, 10);
  const rand = uuid().replace(/-/g, '').slice(0, 6);
  const path = `${day.slice(0, 7)}/${day}/${p}/${day.replace(/-/g, '')}-${now.slice(11, 13)}${now.slice(14, 16)}_${p}_${slot}_${rand}.jpg`;
  await idb('readwrite', (s) => s.put(blob, path));
  return path;
}
/* ---------- ส่งมอบเงินที่สาขา (test mode: localStorage) ---------- */
const MH_KEY = 'pretrip-mock-money-v1';
const mhLoad = (): Record<string, string> => { try { return JSON.parse(localStorage.getItem(MH_KEY) ?? '{}') as Record<string, string>; } catch { return {}; } };
const mhSave = (m: Record<string, string>) => { try { localStorage.setItem(MH_KEY, JSON.stringify(m)); } catch { /* memory only */ } };
const mhOut = (iso?: string): MoneyHandover | null => (iso ? { handed_at: iso, time: new Date(Date.parse(iso) + 7 * 3_600_000).toISOString().slice(11, 16), by: 'โหมดทดสอบ' } : null);
export async function getMoneyHandover(tripId: string) { return mhOut(mhLoad()[tripId]); }
export async function stampMoneyHandover(tripId: string) {
  const t = load().trips.find((x) => x.id === tripId);
  if (!t) throw new Error('ไม่พบบันทึกการทำงานนี้ — กดรีเฟรช');
  if (t.activity_date !== today()) throw new Error('บันทึกได้เฉพาะงานของวันนี้');
  const m = mhLoad();
  if (m[tripId]) throw new Error(`บันทึกส่งมอบเงินไปแล้วเมื่อ ${mhOut(m[tripId])?.time} น.`);
  m[tripId] = new Date().toISOString();
  mhSave(m);
  return mhOut(m[tripId]);
}
export async function undoMoneyHandover(tripId: string) { const m = mhLoad(); delete m[tripId]; mhSave(m); }
/* ---------- ถึงสาขา (test mode: localStorage) ---------- */
const BA_KEY = 'pretrip-mock-arrive-v1';
const baLoad = (): Record<string, string> => { try { return JSON.parse(localStorage.getItem(BA_KEY) ?? '{}') as Record<string, string>; } catch { return {}; } };
const baSave = (m: Record<string, string>) => { try { localStorage.setItem(BA_KEY, JSON.stringify(m)); } catch { /* memory only */ } };
const baOut = (iso?: string): BranchArrival | null => (iso ? { arrived_at: iso, time: new Date(Date.parse(iso) + 7 * 3_600_000).toISOString().slice(11, 16), by: 'โหมดทดสอบ' } : null);
export async function getBranchArrival(tripId: string) { return baOut(baLoad()[tripId]); }
export async function stampBranchArrival(tripId: string) {
  const t = load().trips.find((x) => x.id === tripId);
  if (!t) throw new Error('ไม่พบบันทึกการทำงานนี้');
  if (t.activity_date !== today()) throw new Error('บันทึกได้เฉพาะงานของวันนี้');
  const m = baLoad();
  if (m[tripId]) throw new Error(`บันทึกเวลาถึงสาขาไปแล้วเมื่อ ${baOut(m[tripId])?.time} น.`);
  m[tripId] = new Date().toISOString();
  baSave(m);
  return baOut(m[tripId]);
}
export async function undoBranchArrival(tripId: string) { const m = baLoad(); delete m[tripId]; baSave(m); }
/* ---------- เลขไมล์กลับถึงสาขา (test mode: localStorage) ---------- */
const RM_KEY = 'pretrip-mock-return-mileage-v1';
type RmRow = { mileage: number; photo: string; at: string };
const rmLoad = (): Record<string, RmRow> => { try { return JSON.parse(localStorage.getItem(RM_KEY) ?? '{}') as Record<string, RmRow>; } catch { return {}; } };
const rmSave = (m: Record<string, RmRow>) => { try { localStorage.setItem(RM_KEY, JSON.stringify(m)); } catch { /* memory only */ } };
const rmStart = (tripId: string) => {
  const db = load();
  const t = db.trips.find((x) => x.id === tripId);
  const plate = t ? db.vehicles.find((v) => v.id === t.vehicle_id)?.plate : undefined;
  const vi = t ? db.veh.find((r) => r.inspect_date === t.activity_date && r.plate === plate) : undefined;
  return vi?.mileage ?? null;
};
const rmInfo = (tripId: string): ReturnMileageInfo => {
  const start = rmStart(tripId);
  const r = rmLoad()[tripId];
  return { start_mileage: start, ret: r ? { mileage: r.mileage, distance: start == null ? null : r.mileage - start, photo: r.photo, time: new Date(Date.parse(r.at) + 7 * 3_600_000).toISOString().slice(11, 16), by: 'โหมดทดสอบ' } : null };
};
export async function getReturnMileage(tripId: string) { return rmInfo(tripId); }
export async function saveReturnMileage(tripId: string, mileage: number, photo?: string) {
  const m = rmLoad();
  const start = rmStart(tripId);
  if (start != null && mileage < start) throw new Error(`เลขไมล์น้อยกว่าตอนตรวจรถเช้า (${start.toLocaleString('en-US')})`);
  const p = photo || m[tripId]?.photo;
  if (!p) throw new Error('ถ่ายรูปหน้าปัดเลขไมล์ก่อนบันทึก');
  m[tripId] = { mileage, photo: p, at: new Date().toISOString() };
  rmSave(m);
  return rmInfo(tripId);
}
export async function adminEndWork(tripId: string) {
  const t = load().trips.find((x) => x.id === tripId);
  if (!t) throw new Error('ไม่พบบันทึกนี้');
  if (t.work_ended_at) throw new Error('จบงานไปแล้ว');
  t.work_ended_at = new Date().toISOString();
  persist();
  return { id: tripId, work_ended_at: t.work_ended_at };
}

/* ---------- บันทึกเวลาร้านค้า (test mode: rows in localStorage, pictures in IndexedDB) ---------- */
const SP_KEY = 'pretrip-mock-store-photos-v1';
type SpRow = {
  id: string; date: string; plate: string; taken_at: string; path: string | null;
  photo_replaced_at?: string | null; started_at?: string | null; ended_at?: string | null;
  store_type?: string | null; cases?: number | null;
  cancel?: { at: string; reason: StoreCancelReason; note: string } | null;
  equipment?: Partial<Record<StoreEquipSlot, { taken_at: string; path: string }>>;
  safety?: { id: string; taken_at: string; path: string }[];
};
const spLoad = (): SpRow[] => { try { return JSON.parse(localStorage.getItem(SP_KEY) ?? '[]') as SpRow[]; } catch { return []; } };
const spSave = (rows: SpRow[]) => { try { localStorage.setItem(SP_KEY, JSON.stringify(rows)); } catch { /* memory only */ } };
const spTime = (iso: string) => new Date(Date.parse(iso) + 7 * 3_600_000).toISOString().slice(11, 16);
/** test mode has no login: "my team" = the first vehicle checked today */
const spCheck = () => {
  const r = load().veh.filter((x) => x.inspect_date === today()).sort((a, b) => (a.inspect_time ?? '').localeCompare(b.inspect_time ?? ''))[0];
  return r ? { id: r.id, plate: r.plate } : null;
};
/** that vehicle's work today (test mode): started / ended */
const spWork = (plate: string) => {
  const db = load();
  const v = db.vehicles.find((x) => x.plate === plate);
  const t = v ? db.trips.find((x) => x.activity_date === today() && x.vehicle_id === v.id) : undefined;
  return { started_at: t?.work_started_at ?? null, ended_at: t?.work_ended_at ?? null };
};
/** same rules as the Worker: after เริ่มการทำงาน, until จบงาน; one running store at a time */
function spRules(plate: string, rows: SpRow[], exceptId = '', checkRunning = true) {
  const w = spWork(plate);
  if (!w.started_at) throw new Error(`ยังไม่ได้เริ่มการทำงานของรถ ${plate} — กด "เริ่มการทำงาน" ที่หน้าบันทึกเวลาการทำงานก่อน`);
  if (w.ended_at) throw new Error(`รถ ${plate} จบงานแล้ว — เพิ่มหรือแก้ไขร้านค้าไม่ได้`);
  if (!checkRunning) return;
  const mine = rows.filter((x) => x.date === today() && x.plate === plate).sort((a, b) => a.taken_at.localeCompare(b.taken_at));
  const i = mine.findIndex((x) => x.id !== exceptId && x.started_at && !x.ended_at);
  if (i >= 0) throw new Error(`ยังจับเวลาในร้านที่ ${i + 1} อยู่ — หยุดจับเวลาร้านนั้นก่อน`);
}
async function spOut(r: SpRow): Promise<StorePhoto> {
  const paths = [...(r.path ? [r.path] : []), ...Object.values(r.equipment ?? {}).map((e) => e.path), ...(r.safety ?? []).map((x) => x.path)];
  const urls = await signedUrls(paths);
  const equipment: StorePhoto['equipment'] = {};
  for (const [slot, e] of Object.entries(r.equipment ?? {}) as [StoreEquipSlot, { taken_at: string; path: string }][]) {
    equipment[slot] = { taken_at: e.taken_at, time: spTime(e.taken_at), by: 'โหมดทดสอบ', url: urls[e.path] ?? '' } satisfies StoreEquipPhoto;
  }
  return {
    id: r.id, taken_at: r.taken_at, time: spTime(r.taken_at), by: 'โหมดทดสอบ', url: r.path ? urls[r.path] ?? '' : '',
    cancel: r.cancel ? { ...r.cancel, time: spTime(r.cancel.at), by: 'โหมดทดสอบ' } : null,
    store_type: r.store_type ?? null, cases: r.cases ?? null, photo_replaced_at: r.photo_replaced_at ?? null, started_at: r.started_at ?? null, ended_at: r.ended_at ?? null, equipment,
    safety: FEATURES.storeSafety ? (r.safety ?? []).map((x) => ({ id: x.id, taken_at: x.taken_at, time: spTime(x.taken_at), by: 'โหมดทดสอบ', url: urls[x.path] ?? '' })) : null,
  };
}
/** admin home → ข้อมูลเวลาร้านค้า (test mode): work days in the range, with their stores and money stamps */
export async function adminStoreLog(from: string, to: string): Promise<StoreLogReport> {
  await tick();
  if (from > to) throw new Error('วันที่เริ่มต้องไม่เกินวันที่สิ้นสุด');
  if ((Date.parse(to) - Date.parse(from)) / 86_400_000 > 30) throw new Error('เลือกช่วงวันที่ได้ไม่เกิน 31 วัน');
  const db = load();
  const mh = mhLoad();
  const ba = baLoad();
  const emp = (id?: string | null) => db.employees.find((e) => e.id === id)?.name ?? id ?? '';
  const days = new Map<string, StoreLogDay>();
  for (const t of db.trips.filter((x) => x.activity_date >= from && x.activity_date <= to)) {
    const plate = db.vehicles.find((v) => v.id === t.vehicle_id)?.plate ?? '';
    days.set(`${t.activity_date}|${plate}`, {
      date: t.activity_date, plate, trip_id: t.id, dman: emp(t.dman_id),
      work_started_at: t.work_started_at ?? null, work_ended_at: t.work_ended_at ?? null, arrive: baOut(ba[t.id]), money: mhOut(mh[t.id]), stores: [],
    });
  }
  for (const r of spLoad().filter((x) => x.date >= from && x.date <= to).sort((a, b) => a.taken_at.localeCompare(b.taken_at))) {
    const k = `${r.date}|${r.plate}`;
    if (!days.has(k)) days.set(k, { date: r.date, plate: r.plate, trip_id: null, dman: '', work_started_at: null, work_ended_at: null, arrive: null, money: null, stores: [] });
    days.get(k)!.stores.push(await spOut(r));
  }
  return { from, to, money: true, arrive: FEATURES.branchArrival, days: [...days.values()].sort((a, b) => b.date.localeCompare(a.date) || a.plate.localeCompare(b.plate, 'th')) };
}
/** change one of today's stores (test mode) */
async function spChange(id: string, fn: (r: SpRow) => Promise<void> | void, allowCancelled = false): Promise<StorePhoto> {
  const rows = spLoad();
  const r = rows.find((x) => x.id === id);
  if (!r) throw new Error('ไม่พบร้านนี้ (อาจถูกลบไปแล้ว) — กดรีเฟรช');
  if (r.date !== today()) throw new Error('แก้ไขได้เฉพาะร้านของวันนี้');
  spRules(r.plate, rows, r.id, false);
  if (r.cancel && !allowCancelled) throw new Error('ร้านนี้ยกเลิกแล้ว — กด "กดผิด" เพื่อกลับมาส่งร้านนี้ก่อน จึงจะแก้ไขได้');
  await fn(r);
  spSave(rows);
  return spOut(r);
}
export const replaceStorePhoto = (id: string, blob: Blob) => spChange(id, async (r) => {
  if (r.path) await removePhotos([r.path]);
  const path = `stores/${today()}/${uuid()}.jpg`;
  await idb('readwrite', (s) => s.put(blob, path));
  r.path = path;
  r.photo_replaced_at = new Date().toISOString();
});
export const storeTimer = (id: string, action: 'start' | 'end' | 'resume') => spChange(id, (r) => {
  const now = new Date().toISOString();
  if (action !== 'end') spRules(r.plate, spLoad(), r.id);
  if (action === 'start') {
    if (r.started_at) throw new Error('ร้านนี้เริ่มจับเวลาไปแล้ว');
    r.started_at = now;
  }
  else if (action === 'end') { if (!r.started_at) throw new Error('ยังไม่ได้เริ่มจับเวลาในร้านนี้'); if (r.ended_at) throw new Error('ร้านนี้หยุดจับเวลาไปแล้ว'); r.ended_at = now; }
  else { if (!r.ended_at) throw new Error('ร้านนี้ยังจับเวลาอยู่'); r.ended_at = null; }
});
export const deleteEquipmentPhoto = (id: string, slot: StoreEquipSlot) => spChange(id, async (r) => {
  const old = r.equipment?.[slot];
  if (!old) throw new Error('รูปนี้ถูกลบไปแล้ว — กดรีเฟรช');
  await removePhotos([old.path]);
  const rest = { ...(r.equipment ?? {}) };
  delete rest[slot];
  r.equipment = rest;
});
/** ประเภทร้าน + จำนวนลังที่ต้องส่ง (test mode) */
export const saveStoreInfo = (id: string, info: { store_type: string | null; cases: number | null }) => spChange(id, (r) => {
  if (info.cases !== null && (!Number.isInteger(info.cases) || info.cases < 0 || info.cases > 100000)) throw new Error('จำนวนลังต้องเป็นเลขจำนวนเต็ม 0–100,000');
  r.store_type = info.store_type || null;
  r.cases = info.cases;
});
/** ยกเลิกร้าน / กดผิด (test mode) */
export const cancelStore = (id: string, reason: string, note: string) => spChange(id, (r) => {
  if (r.cancel) throw new Error('ร้านนี้ยกเลิกไปแล้ว — กดรีเฟรช');
  if (reason === 'other' && !note.trim()) throw new Error('เลือก "อื่นๆ" ต้องพิมพ์เหตุผล');
  const now = new Date().toISOString();
  if (r.started_at && !r.ended_at) r.ended_at = now;
  r.cancel = { at: now, reason: reason as StoreCancelReason, note: note.trim().slice(0, 200) };
}, true);
export const uncancelStore = (id: string) => spChange(id, (r) => {
  if (!r.cancel) throw new Error('ร้านนี้ไม่ได้ยกเลิก — กดรีเฟรช');
  r.cancel = null;
}, true);
/** "ลบ" the store-front photo only (test mode) */
export const deleteStoreFrontPhoto = (id: string) => spChange(id, async (r) => {
  if (!r.path) throw new Error('รูปหน้าร้านถูกลบไปแล้ว — กดรีเฟรช');
  await removePhotos([r.path]);
  r.path = null;
});
/** วางกรวย + หนุนล้อ (test mode): 1–10 photos, the timer does not wait for them */
export const addSafetyPhoto = (id: string, blob: Blob) => spChange(id, async (r) => {
  if ((r.safety?.length ?? 0) >= 10) throw new Error('ถ่ายรูปวางกรวยได้สูงสุด 10 รูปต่อร้าน');
  const path = `stores/${today()}/${uuid()}.jpg`;
  await idb('readwrite', (s) => s.put(blob, path));
  r.safety = [...(r.safety ?? []), { id: uuid().replace(/-/g, ''), taken_at: new Date().toISOString(), path }];
});
export const deleteSafetyPhoto = (id: string, photoId: string) => spChange(id, async (r) => {
  const old = r.safety?.find((x) => x.id === photoId);
  if (!old) throw new Error('รูปนี้ถูกลบไปแล้ว — กดรีเฟรช');
  await removePhotos([old.path]);
  r.safety = (r.safety ?? []).filter((x) => x.id !== photoId);
});
export const putEquipmentPhoto = (id: string, slot: StoreEquipSlot, blob: Blob) => spChange(id, async (r) => {
  const old = r.equipment?.[slot];
  if (old) await removePhotos([old.path]);
  const path = `stores/${today()}/${uuid()}.jpg`;
  await idb('readwrite', (s) => s.put(blob, path));
  r.equipment = { ...(r.equipment ?? {}), [slot]: { taken_at: new Date().toISOString(), path } };
});
export async function listStorePhotos(): Promise<StorePhotoDay> {
  const check = spCheck();
  const rows = check ? spLoad().filter((r) => r.date === today() && r.plate === check.plate).sort((a, b) => a.taken_at.localeCompare(b.taken_at)) : [];
  return { date: today(), check, work: check ? spWork(check.plate) : null, rows: await Promise.all(rows.map(spOut)) };
}
export async function addStorePhoto(blob: Blob): Promise<StorePhoto> {
  const check = spCheck();
  if (!check) throw new Error('ยังไม่มีการตรวจรถของทีมคุณวันนี้ — ตรวจรถก่อน แล้วจึงเพิ่มร้านค้าได้');
  spRules(check.plate, spLoad());
  const path = `stores/${today()}/${uuid()}.jpg`;
  const row: SpRow = { id: uuid(), date: today(), plate: check.plate, taken_at: new Date().toISOString(), path };
  await idb('readwrite', (s) => s.put(blob, path));
  spSave([...spLoad(), row]);
  return spOut(row);
}

export async function removePhotos(paths: string[]) {
  for (const p of paths) {
    await idb('readwrite', (s) => s.delete(p)).catch(() => {});
    const u = urlCache.get(p);
    if (u) { URL.revokeObjectURL(u); urlCache.delete(p); }
  }
}
export async function signedUrls(paths: string[]) {
  const out: Record<string, string> = {};
  for (const p of paths) {
    let u = urlCache.get(p);
    if (!u) {
      const blob = await idb<Blob | undefined>('readonly', (s) => s.get(p) as IDBRequest<Blob | undefined>).catch(() => undefined);
      if (!blob) continue;
      u = URL.createObjectURL(blob);
      urlCache.set(p, u);
    }
    out[p] = u;
  }
  return out;
}

/* ---------- PPE ---------- */
/** รูปทีม PPE (test mode): "date|plate" → photo path */
const PPE_PHOTO_KEY = 'pretrip-mock-ppe-photo-v1';
const ppePhotos = (): Record<string, string> => { try { return JSON.parse(localStorage.getItem(PPE_PHOTO_KEY) ?? '{}') as Record<string, string>; } catch { return {}; } };
export async function listPpeInspections(opts: ListOpts) {
  await tick();
  const photos = ppePhotos();
  return load().ppe
    .filter((r) => inRange(r.inspect_date, opts))
    .sort((a, b) => (a.inspect_date + a.employee_id).localeCompare(b.inspect_date + b.employee_id))
    .map((r) => ({ ...ppeSummary(r), team_photo: photos[`${r.inspect_date}|${r.plate}`] ?? null }));
}

export async function savePpeInspections(f: PpeForm) {
  await tick();
  const photos = ppePhotos();
  const pk = `${f.date}|${f.plate.trim()}`;
  if (FEATURES.ppePhoto && !f.photo && !photos[pk]) throw new Error('ถ่ายรูปทีมก่อนบันทึก PPE');
  if (f.photo) { photos[pk] = f.photo; try { localStorage.setItem(PPE_PHOTO_KEY, JSON.stringify(photos)); } catch { /* memory only */ } }
  const db = load();
  let n = 0;
  for (const [emp, items] of Object.entries(f.rows)) {
    if (!Object.keys(items).length) continue;
    const row = { inspect_date: f.date, employee_id: emp, inspector_id: f.inspector, plate: f.plate.trim(), results: { ...items } };
    const existing = db.ppe.find((r) => r.inspect_date === f.date && r.employee_id === emp);
    if (existing) Object.assign(existing, row); else db.ppe.push({ id: uuid(), ...row });
    n++;
  }
  persist();
  return n;
}

export async function deletePpeInspection(id: string) {
  const db = load();
  db.ppe = db.ppe.filter((r) => r.id !== id);
  persist();
}

/* ---------- Time activities ---------- */
/** UTC ISO → Thai HH:MM */
const hhmm = (iso: string) => new Date(Date.parse(iso) + 7 * 3600_000).toISOString().slice(11, 16);
function tripSummary(t: TripRow, db: Db): TripActivity {
  const v = db.vehicles.find((x) => x.id === t.vehicle_id);
  const vi = db.veh.find((r) => r.inspect_date === t.activity_date && r.plate === v?.plate);
  return {
    id: t.id, activity_date: t.activity_date, month: t.activity_date.slice(0, 7),
    start_time: hhmm(t.work_started_at), end_time: t.work_ended_at ? hhmm(t.work_ended_at) : null,
    vehicle_id: t.vehicle_id, plate: v?.plate ?? '', dman_id: t.dman_id,
    vehicle_inspection_id: vi?.id ?? null, inspected: !!vi,
    work_started_at: t.work_started_at, work_ended_at: t.work_ended_at ?? null,
    work_minutes: t.work_started_at && t.work_ended_at
      ? Math.round((Date.parse(t.work_ended_at) - Date.parse(t.work_started_at)) / 60_000) : null,
  };
}

export async function listTripActivities(opts: ListOpts) {
  await tick();
  const db = load();
  return db.trips
    .filter((t) => inRange(t.activity_date, opts))
    .sort((a, b) => a.work_started_at.localeCompare(b.work_started_at))
    .map((t) => tripSummary(t, db));
}


export async function deleteTripActivity(id: string) {
  const db = load();
  db.trips = db.trips.filter((t) => t.id !== id);
  persist();
}

export async function startWork(plate: string) {
  await tick();
  const db = load();
  const v = db.vehicles.find((x) => x.plate === plate.trim());
  if (!v) throw new Error(`ยังไม่ได้ลงทะเบียนรถ ${plate}`);
  const vi = db.veh.find((r) => r.inspect_date === today() && r.plate === v.plate);
  if (!vi) throw new Error(`ยังไม่ได้ตรวจรถทะเบียน ${v.plate} วันนี้ — ตรวจรถก่อนแล้วค่อยเริ่มการทำงาน`);
  if (db.trips.some((x) => x.activity_date === today() && x.vehicle_id === v.id)) throw new Error(`รถ ${v.plate} เริ่มการทำงานของวันนี้ไปแล้ว`);
  const now = new Date().toISOString();
  const t: TripRow = { id: uuid(), activity_date: today(), vehicle_id: v.id, dman_id: vi.dman_id, work_started_at: now };
  db.trips.push(t);
  persist();
  return { id: t.id, work_started_at: now };
}

/** test mode: rounds are not kept (real backend only) */
export async function addShipment(_plate: string, shipment: string) {
  await tick();
  return { id: uuid(), round_no: 2, shipment_no: shipment };
}

export async function endWork(id: string) {
  await tick();
  const t = load().trips.find((x) => x.id === id);
  if (!t) throw new Error('ไม่พบบันทึกนี้');
  if (t.work_ended_at) throw new Error('จบงานไปแล้ว');
  // บันทึกเวลาร้านค้า: a store whose timer still runs blocks "จบงาน" (same as the Worker)
  const plate = load().vehicles.find((v) => v.id === t.vehicle_id)?.plate;
  const mine = spLoad().filter((x) => x.date === t.activity_date && x.plate === plate).sort((a, b) => a.taken_at.localeCompare(b.taken_at));
  const run = mine.findIndex((x) => x.started_at && !x.ended_at);
  if (run >= 0) throw new Error(`ยังจับเวลาในร้านที่ ${run + 1} อยู่ — หยุดจับเวลาร้านนั้นก่อน จึงจะจบงานได้`);
  if (FEATURES.returnMileage && !rmLoad()[id]) throw new Error('บันทึกเลขไมล์กลับถึงสาขาก่อนจบงาน');
  t.work_ended_at = new Date().toISOString();
  persist();
  return { id, work_ended_at: t.work_ended_at };
}

/* ---------- driver licence (test mode: one licence for "me" kept in this browser; photo kept in memory) ---------- */
const LIC_KEY = 'pretrip-mock-license';
let licPhoto: string | null = null;
type MockLic = Omit<DriverLicense, 'status' | 'days_left'>;
function readLic(): MockLic | null {
  try { const raw = localStorage.getItem(LIC_KEY); return raw ? JSON.parse(raw) as MockLic : null; } catch { return null; }
}
const withStatus = (l: MockLic): DriverLicense => ({ ...l, ...licenseStatus(l.expiry_date, l.lifetime, today()) });

export async function getMyLicense(): Promise<LicenseInfo> {
  await tick();
  const l = readLic();
  return { license: l ? withStatus(l) : null, warn_days: 60 };
}
export async function saveMyLicense(f: LicenseForm): Promise<LicenseInfo> {
  await tick();
  if (licPhoto) URL.revokeObjectURL(licPhoto);
  licPhoto = URL.createObjectURL(f.photo);
  const l: MockLic = {
    id: uuid().replace(/-/g, ''), full_name: f.full_name.trim(), license_no: f.license_no.replace(/[\s-]/g, '').toUpperCase(),
    expiry_date: f.lifetime ? null : f.expiry_date, lifetime: f.lifetime, submitted_at: new Date().toISOString(), has_photo: true,
  };
  try { localStorage.setItem(LIC_KEY, JSON.stringify(l)); } catch { /* memory only */ }
  return { license: withStatus(l), warn_days: 60 };
}
export async function listLicenses(): Promise<{ rows: LicenseRow[]; warn_days: number; today: string }> {
  await tick();
  // test mode: the one licence sent from this browser, shown as the first employee's
  const mine = readLic();
  const e = load().employees.find((x) => x.active);
  const rows: LicenseRow[] = [];
  if (mine && e) {
    const l = withStatus(mine);
    rows.push({ user_id: e.id.toLowerCase(), display_name: e.name, employee_id: e.id, employee_name: e.name, license: l, status: l.status });
  }
  return { rows, warn_days: 60, today: today() };
}
export const licensePhotoUrl = (_id: string) => licPhoto ?? '';
