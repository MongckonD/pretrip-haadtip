/**
 * บันทึกเวลาร้านค้า: shared time math for the admin home (src/admin/StoreLog.tsx) and the Data page (DATA เวลาร้านค้า).
 */
import { hhmm } from './storeVisit';
import type { StoreCancel, StoreCancelReason, StoreLogDay, StorePhoto } from './types';

/** ยกเลิกร้าน: reasons the staff pick from (same codes as migration 0034) */
export const CANCEL_REASONS: { code: StoreCancelReason; name: string }[] = [
  { code: 'no_receiver', name: 'ไม่มีคนรับของ' },
  { code: 'closed', name: 'ร้านปิด' },
  { code: 'refused', name: 'ร้านไม่รับสินค้า / ยกเลิกออเดอร์' },
  { code: 'mistake', name: 'เพิ่มร้านผิด / ซ้ำ' },
  { code: 'other', name: 'อื่นๆ' },
];
/** "ร้านปิด" or "อื่นๆ: <note>" */
export const cancelText = (c: StoreCancel) => {
  const name = CANCEL_REASONS.find((x) => x.code === c.reason)?.name ?? c.reason;
  return c.note ? (c.reason === 'other' ? c.note : `${name} · ${c.note}`) : name;
};

/** "HH:MM" Thai time, '' when there is no time */
export const tm = (iso: string | null | undefined) => (iso ? hhmm(iso) : '');
/** minutes inside the store (null while the timer runs or was never started) */
export const storeMin = (s: StorePhoto) => (s.started_at && s.ended_at ? (Date.parse(s.ended_at) - Date.parse(s.started_at)) / 60_000 : null);
/**
 * travel time to store i (minutes), ending at its arrival ("เพิ่มร้านค้า" = store-front photo, server time):
 * store 1 = "เริ่มการทำงาน" → arrival; store 2, 3 … = the timer stop of the store before → arrival.
 * So setting out cones / wheel chocks before the timer is not counted as travel. null when a time is missing.
 * The store before was cancelled (ยกเลิก) and never timed → count from its arrival.
 */
export const travelFrom = (d: StoreLogDay, i: number) => {
  if (i === 0) return d.work_started_at;
  const p = d.stores[i - 1];
  return p.ended_at ?? (p.cancel ? p.taken_at : null);
};
export const travelMin = (d: StoreLogDay, i: number) => {
  const from = travelFrom(d, i);
  const to = d.stores[i]?.taken_at ?? null;
  return from && to ? (Date.parse(to) - Date.parse(from)) / 60_000 : null;
};
/** stores that count in averages / cases / photo totals (not cancelled) */
export const activeStores = (stores: StorePhoto[]) => stores.filter((s) => !s.cancel);
