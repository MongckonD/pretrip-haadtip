/**
 * Feature switches: features still in development stay in the code but are hidden until switched on.
 * Set per build in .env.production (live), .env.staging, and for local development:
 *   npm run dev:store  → test mode with the switches on   (.env.store)
 *   npm run dev:cf     → local Worker + local D1, switches on (.env.cloudflare)
 * To release: set the switch to 1 in .env.production, build and deploy.
 */
const on = (v: string | undefined) => v === '1' || v === 'true';

export const FEATURES = {
  /**
   * staff Time activities → "บันทึกเวลาร้านค้า": the new store-time page (from scratch, contents to be defined).
   * On since 2026-11-29 (live, staging and local development).
   */
  storeLog: on(import.meta.env.VITE_FEATURE_STORE_LOG),
  /**
   * work page "ส่งมอบเงินที่สาขา": a time stamp (server time) under the work clock.
   * On since 2026-11-29 (live, staging and local development).
   */
  moneyHandover: on(import.meta.env.VITE_FEATURE_MONEY_HANDOVER),
  /**
   * PPE "ถ่ายรูปเพื่อยืนยันว่ามีการตรวจ PPE" (team photo required before saving) + admin column "รูปทีม".
   * Staging only for now (live off since 2026-12-01); needs the Worker var FEATURE_PPE_PHOTO too.
   */
  ppePhoto: on(import.meta.env.VITE_FEATURE_PPE_PHOTO),
  /**
   * work page "ถึงสาขา" stamp above the money handover + its column in the admin store log / DATA.
   * Staging only for now (live off since 2026-12-01); needs moneyHandover and the Worker var FEATURE_BRANCH_ARRIVAL too.
   */
  branchArrival: on(import.meta.env.VITE_FEATURE_BRANCH_ARRIVAL),
  /**
   * work page "เลขไมล์กลับถึงสาขา" (mileage + dashboard photo, required before "จบงาน"), its columns in the admin
   * store log / DATA, and admin "จบงานแทน". Staging only for now; needs the Worker var FEATURE_RETURN_MILEAGE too.
   */
  returnMileage: on(import.meta.env.VITE_FEATURE_RETURN_MILEAGE),
  /**
   * a vehicle check goes to the admin only after the whole crew's PPE is saved: admin status "รอตรวจ PPE"
   * (no approve button), staff badge / summary say to check PPE first. Needs the Worker var FEATURE_PPE_FIRST too.
   */
  ppeFirst: on(import.meta.env.VITE_FEATURE_PPE_FIRST),
  /** store page: photos of the cones + wheel chocks (front / rear of the truck); the store timer does not wait for them. Needs the Worker var FEATURE_STORE_SAFETY too. */
  storeSafety: on(import.meta.env.VITE_FEATURE_STORE_SAFETY),
  /** โหมดพนักงาน: an admin linked to an employee gets "หน้าพนักงาน" and works there as staff. Needs the Worker var FEATURE_STAFF_MODE too. */
  staffMode: on(import.meta.env.VITE_FEATURE_STAFF_MODE),
  /**
   * work page: "เริ่มการทำงาน" and "จบการทำงาน" side by side as time stamps (no running clock, no second box).
   * The store page timer ("บันทึกเวลาร้านค้า") uses the same start / stop time stamps.
   * Page layout only — the work record, rules and API stay the same.
   */
  workStamp: on(import.meta.env.VITE_FEATURE_WORK_STAMP),
} as const;

/**
 * app version shown in the menu and on the login page (from package.json), short form: 1.0.0 → "1.0", 1.0.1 → "1.0.1".
 * 2026-11-25: set back to 1.0 before real use starts (the code is not rolled back, only the number) — count up once in use.
 */
export const APP_VERSION: string = __APP_VERSION__.replace(/\.0$/, '');
