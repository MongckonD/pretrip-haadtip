/** Store types and time text shared by the store log pages (บันทึกเวลาร้านค้า, admin ข้อมูลเวลาร้านค้า, DATA เวลาร้านค้า). */

export type StoreType = 'wholesale' | 'general' | 'restaurant' | 'hotel';
export const STORE_TYPES: { code: StoreType; name: string; en: string }[] = [
  { code: 'wholesale', name: 'ร้านขายส่ง', en: 'Wholesale' },
  { code: 'general', name: 'ร้านเบ็ดเตล็ด', en: 'General Trade' },
  { code: 'restaurant', name: 'ร้านอาหาร', en: 'Restaurant' },
  { code: 'hotel', name: 'โรงแรม', en: 'Hotel' },
];
export const storeTypeName = (t: StoreType) => STORE_TYPES.find((s) => s.code === t)?.name ?? t;

/** ISO time → "14:05" (Thai clock) */
export const hhmm = (iso: string) => new Date(iso).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', hour12: false });
