/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** 'cloudflare' = ใช้ Worker API จริง, อย่างอื่น = โหมดทดสอบ */
  readonly VITE_BACKEND?: string;
  /** new staff "บันทึกเวลาร้านค้า" page (staging only for now) */
  readonly VITE_FEATURE_STORE_LOG?: string;
  /** "ส่งมอบเงินที่สาขา" time stamp on the work page (staging only for now) */
  readonly VITE_FEATURE_MONEY_HANDOVER?: string;
}
interface ImportMeta {
  readonly env: ImportMetaEnv;
}
/** package.json version, injected by vite.config.ts */
declare const __APP_VERSION__: string;
