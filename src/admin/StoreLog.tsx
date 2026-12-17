/**
 * Admin home → "ข้อมูลเวลาร้านค้า" (new, from scratch — not the switched-off StoreTimes / DeliveryPlan):
 * Travel time: store 1 = "เริ่มการทำงาน" → its timer start; next stores = timer stop of the store before → timer start.
 * what the teams record on the staff page "บันทึกเวลาร้านค้า" and the work page box "ส่งมอบเงินที่สาขา".
 *   filters (date range ≤ 31 days, vehicle) → summary cards → 1 row per vehicle per day (10 per page)
 *   → "ดูร้าน" opens that day's stores: store-front photo, arrival, time inside, type, cases, fridge / Rack before-after photos.
 *   CSV: 1 row per store (a day without stores = 1 row).
 * Data: GET /api/admin/store-log?from&to (worker/store-photo-routes.ts); every time is the server's.
 * Shown only when the storeLog feature switch is on (staging for now).
 */
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { ComboText } from '../components/Fields';
import { BoxIcon, CameraIcon, CheckCircleIcon, ImageIcon, SearchIcon, StoreIcon, TruckIcon } from '../components/Icons';
import { Lightbox, type LightboxPhoto } from '../components/Lightbox';
import { useMaster } from '../components/MasterContext';
import { adminStoreLog, withBranch } from '../lib/api';
import { BranchFilterField } from '../components/BranchesPanel';
import { activeStores, cancelText, storeMin, tm, travelMin } from '../lib/storeLog';
import { FEATURES } from '../lib/features';
import { storeTypeName, type StoreType } from '../lib/storeVisit';
import type { StoreEquipSlot, StoreLogDay, StoreLogReport, StorePhoto } from '../lib/types';
import { downloadText, errMsg, toCsv, today } from '../lib/utils';

const SLOTS: { slot: StoreEquipSlot; name: string }[] = [
  { slot: 'fridge_before', name: 'ตู้เย็น ก่อน' },
  { slot: 'fridge_after', name: 'ตู้เย็น หลัง' },
  { slot: 'rack_before', name: 'Rack ก่อน' },
  { slot: 'rack_after', name: 'Rack หลัง' },
];

/** CSV: number of วางกรวย photos (switch storeSafety) */
const SAFE_COL = FEATURES.storeSafety ? ['รูปวางกรวย (รูป)'] : [];

/** "2026-11-18" → "11/18/2026" (same as the other report pages) */
const mdy = (iso: string) => `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}`;
const isoDay = (d: Date) => d.toLocaleDateString('sv-SE');
const addDays = (iso: string, n: number) => { const d = new Date(iso + 'T00:00'); d.setDate(d.getDate() + n); return isoDay(d); };
const monthStart = (iso: string) => iso.slice(0, 8) + '01';
const monthEnd = (iso: string) => { const d = new Date(iso.slice(0, 8) + '01T00:00'); d.setMonth(d.getMonth() + 1); d.setDate(0); return isoDay(d); };
const minOf = (a: string, b: string) => (a < b ? a : b);
const t = tm;
const minText = (m: number | null) => (m == null ? '–' : `${m.toFixed(1)} นาที`);
/** time in the store as whole minutes + seconds: 0.1 → "0 นาที 6 วินาที" */
const minSecText = (m: number | null) => {
  if (m == null) return '–';
  const sec = Math.round(m * 60);
  return `${Math.floor(sec / 60)} นาที ${sec % 60} วินาที`;
};
/** cases of the stores that were not cancelled */
const casesOf = (d: StoreLogDay) => activeStores(d.stores).reduce((n, s) => n + (s.cases ?? 0), 0);
const cancelledOf = (d: StoreLogDay) => d.stores.length - activeStores(d.stores).length;
/** arrival time (store-front photo) of the first / last store of the day, cancelled stores left out */
const firstStore = (d: StoreLogDay) => activeStores(d.stores)[0]?.time ?? '';
const lastStore = (d: StoreLogDay) => { const a = activeStores(d.stores); return a.length ? a[a.length - 1].time : ''; };
const timerText = (s: StorePhoto) => (!s.started_at ? 'ยังไม่จับเวลา' : !s.ended_at ? `${t(s.started_at)} – กำลังจับเวลา` : `${t(s.started_at)} – ${t(s.ended_at)}`);

/** branch: สาขา (admin กลาง; null = every branch) */
interface Filters { from: string; to: string; plate: string; branch: number | null }
const todayOnly = (): Filters => ({ from: today(), to: today(), plate: '', branch: null });

export function StoreLog({ refreshKey }: { refreshKey: number }) {
  const [draft, setDraft] = useState<Filters>(todayOnly);
  const [applied, setApplied] = useState<Filters>(todayOnly);
  const [data, setData] = useState<StoreLogReport | null>(null);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');

  const load = useCallback(async () => {
    setError('');
    try { setData(await withBranch(applied.branch, () => adminStoreLog(applied.from, applied.to))); } catch (e) { setError(errMsg(e)); }
  }, [applied.from, applied.to, applied.branch]);
  useEffect(() => { setData(null); void load(); }, [load]);
  // the home page's refresh (button / every 2 minutes on today)
  useEffect(() => { if (refreshKey) void load(); }, [refreshKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const days = useMemo(() => {
    const q = applied.plate.trim().toLowerCase();
    return (data?.days ?? []).filter((d) => !q || d.plate.toLowerCase().includes(q));
  }, [data, applied.plate]);

  function search(next: Filters = draft) {
    if (!next.from || !next.to) return setMsg('เลือกวันที่เริ่มและวันที่สิ้นสุด');
    if (next.from > next.to) return setMsg('วันที่เริ่มต้องไม่เกินวันที่สิ้นสุด');
    if ((Date.parse(next.to) - Date.parse(next.from)) / 86_400_000 > 30) return setMsg('เลือกช่วงวันที่ได้ไม่เกิน 31 วัน');
    setMsg('');
    setDraft(next);
    if (next.from === applied.from && next.to === applied.to && next.branch === applied.branch) void load(); // same range: fetch fresh data
    setApplied(next);
  }
  const quick = (from: string, to: string) => search({ ...draft, from, to });
  const lastMonthDay = addDays(monthStart(today()), -1);
  const set = <K extends keyof Filters>(k: K, v: Filters[K]) => setDraft((f) => ({ ...f, [k]: v }));
  const { vehicles } = useMaster();
  const plateOpts = useMemo(() => vehicles.filter((v) => draft.branch === null || v.branch_id === draft.branch)
    .sort((a, b) => a.plate.localeCompare(b.plate, 'th')).map((v) => ({ value: v.plate })), [vehicles, draft.branch]);

  return (
    <>
      <section className="panel rp-filters">
        <h2 className="rp-title"><span className="rp-dot" />ข้อมูลเวลาร้านค้า</h2>
        <div className="rp-grid">
          <label className="rp-field">
            <span className="ro-label">วันที่จาก</span>
            <input type="date" aria-label="วันที่จาก" value={draft.from} max={today()} onChange={(e) => set('from', e.target.value)} />
          </label>
          <label className="rp-field">
            <span className="ro-label">วันที่ถึง</span>
            <input type="date" aria-label="วันที่ถึง" value={draft.to} max={today()} onChange={(e) => set('to', e.target.value)} />
          </label>
          <BranchFilterField value={draft.branch} onChange={(v) => set('branch', v)} />
          <div className="rp-field">
            <span className="ro-label">ทะเบียนรถ</span>
            <ComboText value={draft.plate} onChange={(v) => set('plate', v)} blank="— ทั้งหมด —" ariaLabel="ค้นหา ทะเบียนรถ" onEnter={() => search()} options={plateOpts} />
          </div>
        </div>
        <div className="row spread rp-actions">
          <div className="row rp-quick" role="group" aria-label="ช่วงวันที่ด่วน">
            <button type="button" className="btn ghost sm" onClick={() => quick(today(), today())}>วันนี้</button>
            <button type="button" className="btn ghost sm" onClick={() => quick(addDays(today(), -6), today())}>7 วันล่าสุด</button>
            <button type="button" className="btn ghost sm" onClick={() => quick(monthStart(today()), today())}>เดือนนี้</button>
            <button type="button" className="btn ghost sm" onClick={() => quick(monthStart(lastMonthDay), minOf(monthEnd(lastMonthDay), today()))}>เดือนที่แล้ว</button>
          </div>
          <div className="row">
            <button type="button" className="btn ghost sm" onClick={() => search(todayOnly())}>ล้างตัวกรอง</button>
            <button type="button" className="btn rp-search" onClick={() => search()}><span className="ii" aria-hidden><SearchIcon /></span>ค้นหาข้อมูล</button>
          </div>
        </div>
        {msg && <div className="error">{msg}</div>}
        {error && <div className="error">{error}</div>}
      </section>

      {!data && !error && <div className="empty">กำลังโหลด…</div>}
      {data && <Cards days={days} money={data.money} />}
      {data && <DayTable days={days} money={data.money} arrive={!!data.arrive} from={applied.from} to={applied.to} />}
    </>
  );
}

/* ---------------- cards ---------------- */

function Cards({ days, money }: { days: StoreLogDay[]; money: boolean }) {
  const all = days.flatMap((d) => d.stores);
  const stores = activeStores(all); // cancelled stores are left out of the averages / cases / photos
  const cancelled = all.length - stores.length;
  const cases = stores.reduce((n, s) => n + (s.cases ?? 0), 0);
  const fullPhotos = stores.filter((s) => SLOTS.every((x) => s.equipment[x.slot])).length;
  const cards = [
    { icon: <TruckIcon />, label: 'รอบส่ง (Shipment)', value: String(days.length), tone: 'all' },
    { icon: <StoreIcon />, label: cancelled ? `ร้านที่ส่ง (ยกเลิก ${cancelled})` : 'ร้านทั้งหมด', value: String(stores.length), tone: 'all' },
    { icon: <BoxIcon />, label: 'ลังที่ต้องส่งรวม', value: cases.toLocaleString('th-TH'), tone: 'wait' },
    { icon: <CameraIcon />, label: 'รูปอุปกรณ์ครบ 4 รูป (ร้าน)', value: `${fullPhotos}/${stores.length}`, tone: 'pass' },
    ...(money ? [{ icon: <CheckCircleIcon />, label: 'ส่งมอบเงินแล้ว (รอบ)', value: `${days.filter((d) => d.money).length}/${days.length}`, tone: 'pass' }] : []),
  ];
  return (
    <div className="rp-cards">
      {cards.map((c) => (
        <div key={c.label} className={`rp-card ${c.tone}`}>
          <span className="rp-ico" aria-hidden="true">{c.icon}</span>
          <div><span>{c.label}</span><b>{c.value}</b></div>
        </div>
      ))}
    </div>
  );
}

/* ---------------- table: 1 row per vehicle per day (10 per page), "ดูร้าน" opens the stores ---------------- */

const PAGE_SIZE = 10;

function DayTable({ days, money, arrive, from, to }: { days: StoreLogDay[]; money: boolean; arrive: boolean; from: string; to: string }) {
  const [page, setPage] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const [zoom, setZoom] = useState<{ photos: LightboxPhoto[]; start: number } | null>(null);
  useEffect(() => { setPage(0); setOpen(null); }, [days]);
  const pages = Math.max(1, Math.ceil(days.length / PAGE_SIZE));
  const p = Math.min(page, pages - 1);
  const shown = days.slice(p * PAGE_SIZE, (p + 1) * PAGE_SIZE);
  // one row per round (shipment): a vehicle delivering twice a day has 2 rows
  const keyOf = (d: StoreLogDay) => d.trip_id ?? `${d.date}|${d.plate}`;
  const cols = 11 + (money ? 1 : 0) + (arrive ? 1 : 0);

  function csv() {
    const head = ['เลข Shipment', 'รอบ', 'วันที่', 'ทะเบียนรถ', 'D-Man', 'เริ่มงาน', 'ถึงร้านแรก', 'ถึงร้านสุดท้าย', 'จบงาน',
      'ร้านที่', 'สถานะร้าน', 'เหตุผลที่ยกเลิก', 'เวลาถึงร้าน', 'เริ่มจับเวลา', 'หยุดจับเวลา', 'เวลาเดินทางมาร้านนี้ (นาที)', 'เวลาในร้าน (นาที)', 'ประเภทร้าน', 'ลังที่ต้องส่ง',
      'รูปหน้าร้าน', ...SAFE_COL, ...SLOTS.map((x) => `รูป ${x.name}`), 'เพิ่มร้านโดย', ...(arrive ? ['ถึงสาขา', 'ถึงสาขา บันทึกโดย'] : []), ...(money ? ['ส่งมอบเงิน', 'ส่งมอบเงิน บันทึกโดย'] : [])];
    const rows: (string | number)[][] = [];
    for (const d of days) {
      const dayCols = [d.shipment_no ?? '', d.round_no ?? 1, mdy(d.date), d.plate, d.dman, t(d.work_started_at), firstStore(d), lastStore(d), t(d.work_ended_at)];
      const moneyCols = [...(arrive ? [d.arrive?.time ?? '', d.arrive?.by ?? ''] : []), ...(money ? [d.money?.time ?? '', d.money?.by ?? ''] : [])];
      if (!d.stores.length) { rows.push([...dayCols, '', '', '', '', '', '', '', '', '', '', '', ...SAFE_COL.map(() => ''), ...SLOTS.map(() => ''), '', ...moneyCols]); continue; }
      d.stores.forEach((s, i) => {
        const m = storeMin(s);
        const tr = travelMin(d, i);
        rows.push([...dayCols, i + 1, s.cancel ? 'ยกเลิก' : 'ส่ง', s.cancel ? cancelText(s.cancel) : '', s.time, t(s.started_at), t(s.ended_at), tr == null ? '' : tr.toFixed(1), m == null ? '' : m.toFixed(1),
          s.store_type ? storeTypeName(s.store_type as StoreType) : '', s.cases ?? '', s.url ? 'มี' : '', ...SAFE_COL.map(() => s.safety?.length ?? 0), ...SLOTS.map((x) => (s.equipment[x.slot] ? 'มี' : '')), s.by, ...moneyCols]);
      });
    }
    downloadText(`store-log-${from}_${to}.csv`, toCsv([head, ...rows]));
  }

  /** every photo of one store, for the photo viewer */
  function photosOf(s: StorePhoto, n: number, plate: string): LightboxPhoto[] {
    return [
      ...(s.url ? [{ url: s.url, title: 'รูปหน้าร้าน', caption: `${plate} · ร้านที่ ${n} · ${s.time} น. · ${s.by}` }] : []),
      ...safetyPhotosOf(s, n, plate),
      ...equipPhotosOf(s, n, plate),
    ];
  }
  /** วางกรวย + หนุนล้อ photos of one store */
  const safetyPhotosOf = (s: StorePhoto, n: number, plate: string): LightboxPhoto[] =>
    (s.safety ?? []).map((x, k) => ({ url: x.url, title: `วางกรวยและหนุนล้อ รูปที่ ${k + 1}`, caption: `${plate} · ร้านที่ ${n} · ${x.time} น. · ${x.by}` }));
  /** photos inside the store (fridge / rack, before / after) */
  const equipPhotosOf = (s: StorePhoto, n: number, plate: string): LightboxPhoto[] => SLOTS.flatMap((x) => {
    const e = s.equipment[x.slot];
    return e ? [{ url: e.url, title: `รูป${x.name}จัดของ`, caption: `${plate} · ร้านที่ ${n} · ${e.time} น. · ${e.by}` }] : [];
  });
  const zoomTo = (s: StorePhoto, n: number, plate: string, url: string) => {
    const photos = photosOf(s, n, plate);
    setZoom({ photos, start: Math.max(0, photos.findIndex((x) => x.url === url)) });
  };

  return (
    <section className="panel">
      <div className="row spread head-row">
        <span className="note">ช่วง {mdy(from)} – {mdy(to)} · พบ {days.length} รอบส่ง (Shipment)</span>
        {days.length > 0 && <button type="button" className="btn ghost sm" onClick={csv}>ดาวน์โหลด CSV</button>}
      </div>
      {!days.length ? <div className="empty">ไม่พบข้อมูลในช่วงหรือเงื่อนไขที่เลือก</div> : (
        <div className="tbl">
          <table className="sum-tbl rp-tbl slg-tbl">
            <thead>
              <tr>
                <th>Shipment</th><th>วันที่</th><th>ทะเบียนรถ</th><th>D-Man</th><th className="num">เริ่มงาน</th><th className="num">ถึงร้านแรก</th><th className="num">ถึงร้านสุดท้าย</th><th className="num">จบงาน</th>
                <th className="num">ร้าน</th><th className="num">ลัง</th>{arrive && <th className="num">ถึงสาขา</th>}{money && <th className="num">ส่งมอบเงิน</th>}<th />
              </tr>
            </thead>
            <tbody>
              {shown.map((d) => {
                const k = keyOf(d);
                const isOpen = open === k;
                return (
                  <Fragment key={k}>
                    <tr className={isOpen ? 'slg-open' : undefined}>
                      <td className="mono"><b>{d.shipment_no || '–'}</b>{(d.round_no ?? 1) > 1 && <span className="ship-tag">รอบ {d.round_no}</span>}</td>
                      <td className="mono">{mdy(d.date)}</td>
                      <td><b>{d.plate}</b></td>
                      <td>{d.dman || '–'}</td>
                      <td className="num">{t(d.work_started_at) || '–'}</td>
                      <td className="num">{firstStore(d) || '–'}</td>
                      <td className="num">{lastStore(d) || '–'}</td>
                      <td className="num">{d.work_ended_at ? t(d.work_ended_at) : d.work_started_at ? <span className="pill w">ยังทำงาน</span> : '–'}</td>
                      <td className="num">{d.stores.length - cancelledOf(d)}</td>
                      <td className="num">{casesOf(d) ? casesOf(d).toLocaleString('th-TH') : '–'}</td>
                      {arrive && <td className="num">{d.arrive ? <span title={`บันทึกโดย ${d.arrive.by}`}>{d.arrive.time}</span> : <span className="note">ยังไม่กด</span>}</td>}
                      {money && <td className="num">{d.money ? <span title={`บันทึกโดย ${d.money.by}`}>{d.money.time}</span> : <span className="note">ยังไม่กด</span>}</td>}
                      <td>
                        <button type="button" className="btn ghost sm" disabled={!d.stores.length} aria-expanded={isOpen}
                          onClick={() => setOpen(isOpen ? null : k)}>{isOpen ? 'ปิด ▴' : 'ดูร้าน ▾'}</button>
                      </td>
                    </tr>
                    {isOpen && (
                      <tr className="slg-detail">
                        <td colSpan={cols}>
                          <div className="slg-stores">
                            {d.stores.map((s, i) => (
                              <article key={s.id} className={`slg-store${s.cancel ? ' cancelled' : ''}`}>
                                <button type="button" className="slg-front" disabled={!s.url} onClick={() => zoomTo(s, i + 1, d.plate, s.url)}
                                  aria-label={s.url ? `ดูรูปหน้าร้าน ร้านที่ ${i + 1}` : 'ไม่มีรูปหน้าร้าน'}>
                                  {s.url ? <img src={s.url} alt="" loading="lazy" /> : <span className="note">ไม่มีรูปหน้าร้าน</span>}
                                </button>
                                <div className="slg-info">
                                  <b>ร้านที่ {i + 1}</b>
                                  <dl className="slg-times">
                                    <dt>ถึงร้าน</dt><dd><b className="mono">{s.time} น.</b><small>โดย {s.by}</small></dd>
                                    <dt>เดินทางมา</dt><dd className="travel"><b>{minText(travelMin(d, i))}</b></dd>
                                    {!s.cancel && <><dt>ในร้าน</dt><dd className="instore"><b>{minSecText(storeMin(s))}</b><small>{timerText(s)}</small></dd></>}
                                  </dl>
                                  {!s.cancel && <span>ประเภท {s.store_type ? storeTypeName(s.store_type as StoreType) : '–'} · ลัง {s.cases ?? '–'}</span>}
                                </div>
                                {/* a cancelled store: no time in the store, type / cases or equipment photos — the reason fills that space */}
                                {s.cancel && (
                                  <div className="slg-cancel-box">
                                    <b>ยกเลิก · {cancelText(s.cancel)}</b>
                                    <span>{s.cancel.time} น. โดย {s.cancel.by}</span>
                                  </div>
                                )}
                                {/* switch storeSafety: two buttons that open the photos (วางกรวย · ภายในร้าน) instead of the thumbnails */}
                                {!s.cancel && FEATURES.storeSafety && (() => {
                                  const sp = safetyPhotosOf(s, i + 1, d.plate), ep = equipPhotosOf(s, i + 1, d.plate);
                                  return (
                                    <div className="slg-photo-btns">
                                      <button type="button" className="btn ghost" disabled={!sp.length} onClick={() => setZoom({ photos: sp, start: 0 })}>
                                        <span className="ii" aria-hidden><ImageIcon /></span>วางกรวย<small>{sp.length} รูป</small>
                                      </button>
                                      <button type="button" className="btn ghost" disabled={!ep.length} onClick={() => setZoom({ photos: ep, start: 0 })}>
                                        <span className="ii" aria-hidden><ImageIcon /></span>ภายในร้าน<small>{ep.length}/4 รูป</small>
                                      </button>
                                    </div>
                                  );
                                })()}
                                {!s.cancel && !FEATURES.storeSafety && <div className="slg-equip">
                                  {SLOTS.map((x) => {
                                    const e = s.equipment[x.slot];
                                    return (
                                      <button key={x.slot} type="button" disabled={!e} onClick={() => e && zoomTo(s, i + 1, d.plate, e.url)}
                                        aria-label={e ? `ดูรูป ${x.name}` : `ไม่มีรูป ${x.name}`}>
                                        {e ? <img src={e.url} alt="" loading="lazy" /> : <span className="note">ไม่มีรูป</span>}
                                        <small>{x.name}</small>
                                      </button>
                                    );
                                  })}
                                </div>}
                              </article>
                            ))}
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {days.length > PAGE_SIZE && (
        <div className="pager" role="navigation" aria-label="เปลี่ยนหน้า">
          <span className="note">แถวที่ {p * PAGE_SIZE + 1}–{Math.min(days.length, (p + 1) * PAGE_SIZE)} จาก {days.length}</span>
          <div className="row">
            <button type="button" className="btn ghost sm" disabled={p === 0} onClick={() => setPage(p - 1)}>‹ ก่อนหน้า</button>
            <span className="pager-no">หน้า {p + 1}/{pages}</span>
            <button type="button" className="btn ghost sm" disabled={p >= pages - 1} onClick={() => setPage(p + 1)}>ถัดไป ›</button>
          </div>
        </div>
      )}
      {zoom && <Lightbox photos={zoom.photos} start={zoom.start} onClose={() => setZoom(null)} />}
    </section>
  );
}

