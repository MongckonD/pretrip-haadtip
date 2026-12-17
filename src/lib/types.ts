/** 1 = ผ่าน, 2 = ไม่ผ่าน, 3 = ไม่เกี่ยวข้อง */
export type VehResult = 1 | 2 | 3;
/** 1 = มี, 2 = ไม่มี */
export type PpeResult = 1 | 2;

/** id = internal key (EMP01; never shown) · code = company employee code (shown everywhere, used to sign in) */
export interface Employee {
  id: string; name: string; role: string; active: boolean; code?: string;
  /** สาขา (migration 0041): null = ยังไม่ระบุสาขา */
  branch_id?: number | null;
  /** ซ่อน (migration 0033): kept for sign-in / old records, left out of lists and pickers */
  hidden?: boolean;
}
export interface Vehicle { id: string; plate: string; type: string; active: boolean; branch_id?: number | null }
/** สาขา (GET /api/master: the ones this account may see / pick) */
export interface Branch { id: number; code: string; name: string; active: boolean }
export interface CheckItem { item_no: number; name: string; hint: string; active: boolean }
export interface PpeItem { code: string; name: string; sort_order: number; active: boolean }
export interface PhotoSlot { code: string; name: string; sort_order: number }

export interface Master {
  employees: Employee[];
  vehicles: Vehicle[];
  checkItems: CheckItem[];
  ppeItems: PpeItem[];
  photoSlots: PhotoSlot[];
  /** ตำแหน่งที่เลือกได้ (ตาราง employee_roles) */
  roles: string[];
  /** สาขา: admin กลาง all · everyone else their own (none while not given one). Not in test mode. */
  branches?: Branch[];
  /** the account's branch (null = admin กลาง, or not given one yet) */
  my_branch?: number | null;
  /** admin กลาง: sees and manages every branch */
  central?: boolean;
}

/** A vehicle check as the Worker sends it (GET /api/vehicle-inspections) */
export interface VehicleInspection {
  id: string;
  inspect_date: string;
  inspect_time: string | null;
  dman_id: string;
  helper1_id: string | null;
  helper2_id: string | null;
  helper3_id?: string | null;
  plate: string;
  mileage: number | null;
  note: string;
  month: string;
  results: Record<string, VehResult>;
  photos: Record<string, string>;
  /** failed items: note (required) + photo (optional), keyed by item_no */
  defects?: Record<string, Defect>;
  pass_count: number;
  fail_count: number;
  na_count: number;
  filled_count: number;
  photo_count: number;
  overall_result: 1 | 2 | null;
  photo_status: 0 | 1 | 2;
  /** set when an admin approves the check (null = waiting for approval) */
  approved_at?: string | null;
  approved_by?: string | null;
  /** set when an admin rejects the check (ไม่อนุมัติ) with a reason; cleared when staff re-send or an admin approves */
  rejected_at?: string | null;
  rejected_by?: string | null;
  reject_reason?: string;
  /** who saved it and when (real backend only) */
  created_by?: string | null;
  updated_by?: string | null;
  updated_at?: string;
  /** login names: who saved it first / who saved it last (real backend only) */
  created_by_name?: string | null;
  updated_by_name?: string | null;
  /** เลขไมล์กลับถึงสาขา switch on: that day's work record (null = not started) and the return reading (null = not saved) */
  trip?: { id: string; work_started_at: string | null; work_ended_at: string | null } | null;
  /** เลข Shipment of each round that day (round 1 comes with the check), with that round's work clock */
  shipments?: ShipmentRound[];
  /** switch ppeFirst: every crew member's PPE saved that day (false = not sent to the admin yet) */
  ppe_done?: boolean;
  ret?: ReturnMileage | null;
}

/** A PPE sheet as the Worker sends it (GET /api/ppe-inspections) */
export interface PpeInspection {
  id: string;
  inspect_date: string;
  employee_id: string;
  inspector_id: string;
  plate: string;
  month: string;
  results: Record<string, PpeResult>;
  have_count: number;
  missing_count: number;
  filled_count: number;
  status: 'ครบ' | 'ไม่ครบ' | 'อุปกรณ์ไม่ครบ';
  /** รูปทีม (migration 0035): photo path of the team's PPE photo that day, or null */
  team_photo?: string | null;
}

/** one delivery round (เลข Shipment) of a vehicle check; trip = its work record (null = not started) */
export interface ShipmentRound { round: number; no: string; trip: string | null; started: string | null; ended: string | null }

export interface VehicleForm {
  id: string | null;
  date: string;
  time: string;
  dman: string;
  h1: string;
  h2: string;
  h3: string;
  /** เลข Shipment of round 1 (digits only, required) */
  shipment: string;
  plate: string;
  mileage: string;
  note: string;
  results: Record<number, VehResult>;
  photos: Record<string, string>;
  /** note + photo for items marked ไม่ผ่าน (2) */
  defects: Record<number, Defect>;
}

/** A failed check item's note and (optional) photo — stored in vehicle_inspection_results.remark / photo_r2_key */
export interface Defect { note: string; photo: string | null }

/** Row of v_trip_activity_summary (1 vehicle / 1 day) */
export interface TripActivity {
  id: string;
  activity_date: string;
  month: string;
  /** Thai HH:MM of the start / end of work (from work_started_at / work_ended_at) */
  start_time: string;
  end_time?: string | null;
  vehicle_id: string;
  plate: string;
  dman_id: string;
  vehicle_inspection_id: string | null;
  /** มีใบตรวจรถของวันเดียวกันแล้ว */
  inspected: boolean;
  /** work clock (UTC ISO timestamps set by the server); minutes once ended */
  work_started_at: string;
  work_ended_at?: string | null;
  work_minutes?: number | null;
  /** round of the day (1, 2 …) and its เลข Shipment (null for a record made before shipments existed) */
  round_no?: number;
  shipment_no?: string | null;
}


export interface PpeForm {
  date: string;
  plate: string;
  inspector: string;
  rows: Record<string, Record<string, PpeResult>>;
  /** a newly taken team photo (path from uploadPhoto); empty = keep the one already saved today */
  photo?: string;
}

/** which records to list: one day, one month, or a date range (from–to, inclusive) */
export interface ListOpts { date?: string; month?: string; from?: string; to?: string }

/** ส่งมอบเงินที่สาขา: the time stamp of a work day (server time) */
export interface MoneyHandover { handed_at: string; time: string; by: string }
/** ถึงสาขา (migration 0036): time the team arrived at the branch */
export interface BranchArrival { arrived_at: string; time: string; by: string }
/** เลขไมล์กลับถึงสาขา (migration 0037): the saved return reading; distance = mileage − morning check mileage */
export interface ReturnMileage { mileage: number; distance: number | null; photo: string; time: string | null; by: string }
export interface ReturnMileageInfo { start_mileage: number | null; ret: ReturnMileage | null }

/** บันทึกเวลาร้านค้า: before / after photos of the equipment inside a store */
export type StoreEquipSlot = 'fridge_before' | 'fridge_after' | 'rack_before' | 'rack_after';
/** วางกรวย + หนุนล้อ (migrations 0038–0039): 1–10 photos per store, taken before the store timer */
export interface StoreSafetyPhoto { id: string; taken_at: string; time: string; by: string; url: string }
export interface StoreEquipPhoto { taken_at: string; time: string; by: string; url: string }
/** บันทึกเวลาร้านค้า: one store of the team's vehicle today (arrival = store-front photo, server time) */
export interface StorePhoto {
  id: string;
  /** arrival: UTC ISO, server clock */
  taken_at: string;
  /** Thai HH:MM of the arrival */
  time: string;
  /** who added the store (display name) */
  by: string;
  /** the store-front picture ('' after it was deleted — the store stays) */
  url: string;
  /** the store-front photo was changed at (UTC ISO) */
  photo_replaced_at: string | null;
  /** ประเภทร้าน (STORE_TYPES code) — null until picked */
  store_type: string | null;
  /** จำนวนลังที่ต้องส่ง — null until filled in */
  cases: number | null;
  /** timer inside the store (UTC ISO, server clock) */
  started_at: string | null;
  ended_at: string | null;
  equipment: Partial<Record<StoreEquipSlot, StoreEquipPhoto>>;
  /** วางกรวย + หนุนล้อ photos, oldest first (null = switch off) */
  safety: StoreSafetyPhoto[] | null;
  /** ยกเลิกร้าน (migration 0034): null = not cancelled */
  cancel: StoreCancel | null;
}
export type StoreCancelReason = 'no_receiver' | 'closed' | 'refused' | 'mistake' | 'other';
export interface StoreCancel { at: string; time: string; reason: StoreCancelReason; note: string; by: string }
/** admin home → ข้อมูลเวลาร้านค้า: one vehicle's work day (GET /api/admin/store-log) */
export interface StoreLogDay {
  date: string;
  plate: string;
  trip_id: string | null;
  /** round of the day and its เลข Shipment (one row per shipment) */
  round_no?: number;
  shipment_no?: string | null;
  /** D-Man of that work day */
  dman: string;
  work_started_at: string | null;
  work_ended_at: string | null;
  /** ถึงสาขา (null = not pressed) */
  arrive: BranchArrival | null;
  /** ส่งมอบเงินที่สาขา (null = not pressed) */
  money: MoneyHandover | null;
  stores: StorePhoto[];
}
export interface StoreLogReport { from: string; to: string; /** money stamps switched on */ money: boolean; /** ถึงสาขา switched on */ arrive?: boolean; days: StoreLogDay[] }
export interface StorePhotoDay {
  date: string;
  /** today's vehicle check of my team (null = no check yet → cannot add) */
  check: { id: string; plate: string } | null;
  /** that vehicle's work today (box บันทึกก่อนออกงาน): stores only after เริ่มการทำงาน and until จบงาน */
  work: { started_at: string | null; ended_at: string | null; round_no?: number | null; shipment_no?: string | null } | null;
  rows: StorePhoto[];
}
