/**
 * Admin home ("หน้าหลัก"): ข้อมูลเวลาร้านค้า — stores, time inside, photos, money handover by date range (StoreLog)
 * The vehicle / PPE progress of the day lives on its own tabs (สถานะรถ, PPE, สรุป).
 * Today's view refreshes itself every 2 minutes (only while the page is open on today).
 */
import { Suspense, lazy, useEffect, useState } from 'react';
import { RefreshButton } from '../components/RefreshButton';
import { FEATURES } from '../lib/features';
import { today } from '../lib/utils';
import { useMaster } from '../components/MasterContext';
import { BranchOverview } from './BranchOverview';

// ข้อมูลเวลาร้านค้า — from the staff page "บันทึกเวลาร้านค้า" + "ส่งมอบเงินที่สาขา" (loaded only when its switch is on)
const StoreLog = lazy(() => import('./StoreLog').then((m) => ({ default: m.StoreLog })));

const thDay = (d: string) => new Date(`${d}T00:00`).toLocaleDateString('th-TH', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const hhmm = (d: Date) => d.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' });

export function AdminHomePage({ go }: { go: (tab: string) => void }) {
  // always today (other days: the date box of each section)
  const master = useMaster();
  const [date] = useState(today());
  // bumping it reloads the store times (refresh button / every 2 minutes on today)
  const [refreshKey, setRefreshKey] = useState(0);
  const [updated, setUpdated] = useState(new Date());
  const refresh = () => { setRefreshKey((k) => k + 1); setUpdated(new Date()); };
  useEffect(() => setUpdated(new Date()), [date]);
  useEffect(() => {
    if (date !== today()) return;
    const t = window.setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, 120_000);
    return () => window.clearInterval(t);
  }, [date]);

  return (
    <div className="home">
      <section className="panel home-head">
        <div>
          <h2 className="flush">{date === today() ? 'วันนี้' : 'ย้อนหลัง'} · {thDay(date)}</h2>
          <span className="note">อัปเดตล่าสุด {hhmm(updated)} น.{date === today() && ' · รีเฟรชเองทุก 2 นาที'}</span>
        </div>
        <div className="row">
          <RefreshButton onRefresh={refresh} />
        </div>
      </section>

      {/* admin กลาง looking at every branch: one line per branch for the day */}
      {master.central && master.viewBranch === null && <BranchOverview refreshKey={refreshKey} />}

      {/* ข้อมูลเวลาร้านค้า (store log + money handover) */}
      {FEATURES.storeLog && (
        <Suspense fallback={<div className="empty">กำลังโหลด…</div>}><StoreLog refreshKey={refreshKey} /></Suspense>
      )}
      {/* store log switched off: point to the pages that are in use instead of an empty page */}
      {!FEATURES.storeLog && (
        <section className="panel">
          <p className="note">ส่วนร้านค้าปิดไว้ชั่วคราว · ดูงานของวันนี้ได้ที่หน้าเหล่านี้</p>
          <div className="row">
            <button type="button" className="btn ghost" onClick={() => go('vs')}>สถานะรถ / อนุมัติ</button>
            <button type="button" className="btn ghost" onClick={() => go('ppe')}>ผลการตรวจ PPE</button>
            <button type="button" className="btn ghost" onClick={() => go('sum')}>สรุปผลการทำงาน</button>
          </div>
        </section>
      )}
    </div>
  );
}
