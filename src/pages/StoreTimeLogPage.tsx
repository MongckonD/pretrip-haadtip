/**
 * Staff → Time activities → "บันทึกเวลาร้านค้า" (/time-activities/store-log).
 * New page, written from scratch (the old store list / store timer is not used here).
 *
 *   list   "เพิ่มร้านค้า" = take a photo of the store front on arrival — no form. The server stamps the time.
 *          The list belongs to the team's vehicle today: everyone on today's vehicle check sees the same stores.
 *   store-front photo: ถ่ายใหม่ (retake). Equipment photos: ถ่ายใหม่ · ลบ (tap twice).
 *   "ยกเลิกร้าน" (migration 0034): the store stays in the list, marked cancelled with a reason (ไม่มีคนรับของ, ร้านปิด …);
 *   "กดผิด" brings it back. A cancelled store cannot change, and a running timer stops when it is cancelled.
 *   detail tap a store: change the store-front photo · timer inside the store (start / stop / stopped by mistake)
 *          · before / after photos of the fridge (ตู้เย็น) and the rack
 *          · switch storeSafety: วางกรวย + หนุนล้อ photos (1–10) above the timer; the timer starts only with at least one,
 *            and once it started the last one cannot be deleted
 *
 * Shown only when the storeLog feature switch is on (staging), see src/lib/features.ts.
 * API: worker/store-photo-routes.ts (tables store_photos + store_equipment_photos, migrations 0028–0029).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ConfirmButton } from '../components/ConfirmButton';
import { CameraIcon } from '../components/Icons';
import { Lightbox } from '../components/Lightbox';
import { RefreshButton } from '../components/RefreshButton';
import { useToast } from '../components/Toast';
import { NoCheckYet } from '../components/TodayChecks';
import { addSafetyPhoto, addStorePhoto, cancelStore, deleteEquipmentPhoto, deleteSafetyPhoto, listStorePhotos, uncancelStore, saveStoreInfo, putEquipmentPhoto, replaceStorePhoto, storeTimer } from '../lib/api';
import { shrinkImage } from '../lib/image';
import type { StoreEquipSlot, StorePhoto, StorePhotoDay } from '../lib/types';
import { CANCEL_REASONS, cancelText } from '../lib/storeLog';
import { FEATURES } from '../lib/features';
import { STORE_TYPES, storeTypeName, type StoreType } from '../lib/storeVisit';
import { errMsg } from '../lib/utils';

const EQUIPMENT: { name: string; before: StoreEquipSlot; after: StoreEquipSlot }[] = [
  { name: 'ตู้เย็น', before: 'fridge_before', after: 'fridge_after' },
  { name: 'Rack', before: 'rack_before', after: 'rack_after' },
];
const SLOT_NAME: Record<StoreEquipSlot, string> = {
  fridge_before: 'ตู้เย็น · ก่อน', fridge_after: 'ตู้เย็น · หลัง', rack_before: 'Rack · ก่อน', rack_after: 'Rack · หลัง',
};
const SAFETY_MAX = 10;

const thTime = (iso: string | null) => (iso ? new Date(Date.parse(iso) + 7 * 3_600_000).toISOString().slice(11, 16) : '');
/** seconds → m:ss (or h:mm:ss) */
function clock(sec: number) {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${m}:${String(x).padStart(2, '0')}`;
}
const secondsIn = (r: StorePhoto, now: number) =>
  r.started_at ? ((r.ended_at ? Date.parse(r.ended_at) : now) - Date.parse(r.started_at)) / 1000 : 0;
/** time inside a stopped store: minutes, or m:ss under a minute */
const inStore = (sec: number) => (sec < 60 ? clock(sec) : `${Math.round(sec / 60)} นาที`);
const equipCount = (r: StorePhoto) => Object.keys(r.equipment ?? {}).length;
const safetyCount = (r: StorePhoto) => r.safety?.length ?? 0;

/** what the hidden camera input is for this time */
type Target = { kind: 'add' } | { kind: 'front'; id: string } | { kind: 'equip'; id: string; slot: StoreEquipSlot } | { kind: 'safety'; id: string };

export function StoreTimeLogPage({ goVehicle, goWork }: { goVehicle?: () => void; goWork?: () => void }) {
  const toast = useToast();
  const [day, setDay] = useState<StorePhotoDay | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [openId, setOpenId] = useState<string | null>(null);
  const [zoom, setZoom] = useState<{ photos: { url: string; caption: string }[]; start: number } | null>(null);
  const [now, setNow] = useState(Date.now());
  const fileRef = useRef<HTMLInputElement>(null);
  const target = useRef<Target>({ kind: 'add' });
  // stores can change only between เริ่มการทำงาน and จบงาน (the Worker checks the same)
  const locked = !day?.work?.started_at || !!day?.work?.ended_at;

  const reload = useCallback(async () => {
    try { setDay(await listStorePhotos()); setError(''); }
    catch (e) { setError(errMsg(e)); }
  }, []);
  useEffect(() => { void reload(); }, [reload]);

  // a running timer ticks every second (workStamp shows time stamps only, no ticking)
  const running = !FEATURES.workStamp && !!day?.rows.some((r) => r.started_at && !r.ended_at);
  useEffect(() => {
    if (!running) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [running]);

  /** put the changed store into the list without a full reload */
  const merge = (r: StorePhoto) => setDay((d) => (d ? { ...d, rows: d.rows.map((x) => (x.id === r.id ? r : x)) } : d));

  function camera(t: Target) {
    target.current = t;
    fileRef.current?.click();
  }

  async function onPhoto(file: File | undefined) {
    if (!file) return;
    const t = target.current;
    setBusy(t.kind === 'equip' ? t.slot : t.kind);
    try {
      const blob = await shrinkImage(file);
      if (t.kind === 'add') {
        const r = await addStorePhoto(blob);
        toast(`เพิ่มร้านค้าแล้ว · ${r.time} น.`);
        await reload();
      } else if (t.kind === 'front') {
        merge(await replaceStorePhoto(t.id, blob));
        toast('เปลี่ยนรูปหน้าร้านแล้ว');
      } else if (t.kind === 'safety') {
        merge(await addSafetyPhoto(t.id, blob));
        toast('บันทึกรูปวางกรวยแล้ว');
      } else {
        merge(await putEquipmentPhoto(t.id, t.slot, blob));
        toast(`บันทึกรูป ${SLOT_NAME[t.slot]} แล้ว`);
      }
    } catch (e) {
      toast('บันทึกรูปไม่สำเร็จ: ' + errMsg(e));
    } finally {
      setBusy('');
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  async function onTimer(id: string, action: 'start' | 'end' | 'resume') {
    setBusy(action);
    try {
      const r = await storeTimer(id, action);
      merge(r);
      setNow(Date.now());
      toast(action === 'start' ? `เริ่มจับเวลาในร้าน · ${thTime(r.started_at)} น.` : action === 'end' ? `หยุดจับเวลา · ${thTime(r.ended_at)} น.` : 'จับเวลาต่อแล้ว');
    } catch (e) {
      toast('ไม่สำเร็จ: ' + errMsg(e));
      void reload(); // a teammate may have pressed it on another phone
    } finally {
      setBusy('');
    }
  }

  /** "ลบ" an equipment photo (tap twice, never a pop-up) */
  async function onDelete(id: string, slot: StoreEquipSlot) {
    setBusy(`del-${slot}`);
    try {
      merge(await deleteEquipmentPhoto(id, slot));
      toast(`ลบรูป ${SLOT_NAME[slot]} แล้ว`);
    } catch (e) {
      toast('ลบไม่สำเร็จ: ' + errMsg(e));
      void reload();
    } finally {
      setBusy('');
    }
  }

  /** "ลบ" one วางกรวย photo (tap twice) */
  async function onDeleteSafety(id: string, photoId: string) {
    setBusy(`del-${photoId}`);
    try {
      merge(await deleteSafetyPhoto(id, photoId));
      toast('ลบรูปวางกรวยแล้ว');
    } catch (e) {
      toast('ลบไม่สำเร็จ: ' + errMsg(e));
      void reload();
    } finally {
      setBusy('');
    }
  }

  /** the two buttons under every photo: ถ่ายใหม่ · ลบ */
  const photoActions = (retake: () => void, del: () => void, delText: string, busyKey: string, off = false) => (
    <div className="sl-actions">
      <button type="button" className="btn ghost sm" disabled={!!busy || locked || off} onClick={retake}>
        <span className="ii" aria-hidden><CameraIcon /></span>{busy === busyKey ? 'กำลังบันทึก…' : 'ถ่ายใหม่'}
      </button>
      <ConfirmButton className="btn ghost sm sl-del" disabled={!!busy || locked || off} onConfirm={del} confirmText={delText}>ลบ</ConfirmButton>
    </div>
  );
  /** one equipment photo slot: picture, time, then ถ่าย / ถ่ายใหม่ · ลบ */
  const photoCell = (r: StorePhoto, slot: StoreEquipSlot, label: string, off: boolean, zoomTo: (url: string) => void) => {
    const e = r.equipment[slot];
    const take = () => camera({ kind: 'equip', id: r.id, slot });
    return (
      <div key={slot} className="sl-equip-cell">
        <span className="note">{label}</span>
        <button type="button" className="sl-equip-img" disabled={!e} onClick={() => e && zoomTo(e.url)}
          aria-label={e ? `ดูรูป ${SLOT_NAME[slot]}` : `ยังไม่มีรูป ${SLOT_NAME[slot]}`}>
          {e ? <img src={e.url} alt={SLOT_NAME[slot]} loading="lazy" /> : <span className="note">ยังไม่มีรูป</span>}
        </button>
        {e && <span className="note">{e.time} น. · {e.by}</span>}
        {e ? photoActions(take, () => void onDelete(r.id, slot), 'แตะอีกครั้งเพื่อลบรูป', slot, off) : (
          <button type="button" className="btn sm" disabled={!!busy || off} onClick={take}>
            <span className="ii" aria-hidden><CameraIcon /></span>{busy === slot ? 'กำลังบันทึก…' : `ถ่ายรูป${label}`}
          </button>
        )}
      </div>
    );
  };
  /** store-front photo: ถ่ายใหม่ (or ถ่ายรูปหน้าร้าน when there is none) */
  const frontButton = (r: StorePhoto) => (
    <button type="button" className={`btn sm${r.url ? ' ghost' : ''}`} disabled={!!busy || locked || !!r.cancel} onClick={() => camera({ kind: 'front', id: r.id })}>
      <span className="ii" aria-hidden><CameraIcon /></span>{busy === 'front' ? 'กำลังบันทึก…' : r.url ? 'ถ่ายใหม่' : 'ถ่ายรูปหน้าร้าน'}
    </button>
  );
  /** "ยกเลิกร้าน" (or, once cancelled, the banner with "กดผิด") */
  const cancelBox = (r: StorePhoto, n: number) => (
    <StoreCancelBox key={`c-${r.id}`} r={r} n={n} disabled={!!busy || locked} onChanged={merge} />
  );

  // camera only: the photos prove the team was at the store; the server stamps every time
  const input = (
    <input ref={fileRef} type="file" accept="image/*" capture="environment" hidden disabled={!!busy || locked}
      aria-label="ถ่ายรูป" onChange={(e) => void onPhoto(e.target.files?.[0])} />
  );

  if (error && !day) {
    return (
      <section className="panel">
        <h2>บันทึกเวลาร้านค้า</h2>
        <div className="error">โหลดข้อมูลไม่สำเร็จ: {error}</div>
        <RefreshButton onRefresh={reload} />
      </section>
    );
  }
  if (!day) return <div className="empty">กำลังโหลด…</div>;
  if (!day.check) {
    return <NoCheckYet title="บันทึกเวลาร้านค้า" then="จึงเพิ่มร้านค้าได้" goVehicle={goVehicle} onRefresh={reload} />;
  }

  const rows = day.rows;
  const idx = openId ? rows.findIndex((r) => r.id === openId) : -1;
  // same work rule as the old store timer: after เริ่มการทำงาน (box บันทึกก่อนออกงาน), until จบงาน
  const notStarted = !day.work?.started_at;
  const ended = !!day.work?.ended_at;
  // one store at a time: the store whose timer still runs (number in the list)
  const runIdx = rows.findIndex((r) => r.started_at && !r.ended_at);
  const workNotice = notStarted ? (
    <div className="st-locked" role="status">
      <span><b>ยังไม่ได้เริ่มการทำงาน</b></span>
      {goWork && <button type="button" className="btn sm" onClick={goWork}>ไปที่บันทึกเวลาการทำงาน</button>}
    </div>
  ) : ended ? (
    <div className="st-locked" role="status">
      <span><b>จบงาน{(day.work?.round_no ?? 1) > 1 ? `รอบที่ ${day.work?.round_no}` : ''}แล้ว ({thTime(day.work?.ended_at ?? null)} น.)</b>
        {' '}มีส่งรอบต่อไป? เพิ่มเลข Shipment ที่หน้าตรวจรถ แล้วกด "เริ่มการทำงาน" ใหม่</span>
    </div>
  ) : null;
  const lightbox = zoom && <Lightbox photos={zoom.photos} start={zoom.start} onClose={() => setZoom(null)} />;

  /* ---------- one store ---------- */
  if (idx >= 0) {
    const r = rows[idx];
    const n = idx + 1;
    const sec = secondsIn(r, now);
    const otherRunning = runIdx >= 0 && runIdx !== idx;
    const rl = locked || !!r.cancel; // a cancelled store cannot change
    const photos = [...(r.url ? [{ url: r.url, title: 'รูปหน้าร้าน', caption: `ร้านที่ ${n}` }] : []),
      ...(Object.entries(r.equipment) as [StoreEquipSlot, { url: string; time: string; by: string }][])
        .map(([s, e]) => ({ url: e.url, title: `รูป${SLOT_NAME[s].replace(' · ', ' ')}จัดของ`, caption: `ร้านที่ ${n} · ${e.time} น. · ${e.by}` })),
      ...(r.safety ?? []).map((x, k) => ({ url: x.url, title: `วางกรวยและหนุนล้อ รูปที่ ${k + 1}`, caption: `ร้านที่ ${n} · ${x.time} น. · ${x.by}` }))];
    const zoomTo = (url: string) => setZoom({ photos, start: Math.max(0, photos.findIndex((p) => p.url === url)) });
    // วางกรวย + หนุนล้อ: highlighted until the first photo; the timer does not wait for it
    const needSafety = FEATURES.storeSafety && !r.cancel && safetyCount(r) === 0;
    const safetyBox = FEATURES.storeSafety && !r.cancel && (
      <div className={`sl-safety${needSafety ? '' : ' done'}`}>
        <div className="row spread">
          <h3 className="flush">วางกรวยและหนุนล้อ</h3>
          <span className="note">{safetyCount(r)} รูป</span>
        </div>
        <span className="note">ถ่ายรูปให้เห็นกรวยและหมอนหนุนล้อ ถ่ายได้หลายรูป</span>
        {safetyCount(r) > 0 && (
          <div className="sl-safety-grid">
            {(r.safety ?? []).map((x, k) => (
              <div key={x.id} className="sl-equip-cell">
                <button type="button" className="sl-equip-img" onClick={() => zoomTo(x.url)} aria-label={`ดูรูปวางกรวย ${k + 1}`}>
                  <img src={x.url} alt={`วางกรวย ${k + 1}`} loading="lazy" />
                </button>
                <span className="note">{x.time} น. · {x.by}</span>
                <ConfirmButton className="btn ghost sm sl-del" disabled={!!busy || rl}
                  onConfirm={() => void onDeleteSafety(r.id, x.id)} confirmText="แตะอีกครั้งเพื่อลบ">ลบ</ConfirmButton>
              </div>
            ))}
          </div>
        )}
        <button type="button" className={`btn${needSafety ? '' : ' ghost'}`} disabled={!!busy || rl || safetyCount(r) >= SAFETY_MAX}
          onClick={() => camera({ kind: 'safety', id: r.id })}>
          <span className="ii" aria-hidden><CameraIcon /></span>{busy === 'safety' ? 'กำลังบันทึก…' : safetyCount(r) ? 'ถ่ายเพิ่ม' : 'ถ่ายรูปวางกรวย'}
        </button>
      </div>
    );
    return (
      <section className="panel sl">
        {input}
        <div className="row spread">
          <button type="button" className="btn ghost sm" onClick={() => setOpenId(null)}>‹ กลับไปรายการร้าน</button>
          <RefreshButton onRefresh={reload} />
        </div>
        <div>
          <h2 className="flush">ร้านที่ {n}</h2>
          <span className="note">ถึงร้าน {r.time} น. · เพิ่มโดย {r.by}{r.photo_replaced_at ? ` · เปลี่ยนรูปหน้าร้านเมื่อ ${thTime(r.photo_replaced_at)} น.` : ''}</span>
        </div>

        {workNotice}
        <div className="sl-front">
          <button type="button" className="sl-front-img" disabled={!r.url} onClick={() => r.url && zoomTo(r.url)} aria-label={`ดูรูปหน้าร้านที่ ${n}`}>
            {r.url ? <img src={r.url} alt={`หน้าร้านที่ ${n}`} /> : <span className="note">ยังไม่มีรูปหน้าร้าน</span>}
          </button>
          <div className="sl-actions">{frontButton(r)}</div>
        </div>
        {r.cancel && cancelBox(r, n)}

        <div className="sl-timer">
          {FEATURES.workStamp ? (
            <>
              {/* workStamp: start and stop side by side, each a time stamp once pressed (like เริ่มงาน / จบงาน) */}
              <span className="note">เวลาในร้าน{r.started_at && r.ended_at ? ` ${inStore(sec)}` : ''}</span>
              <div className="work-stamps">
                {r.started_at ? (
                  <div className="work-stamp start"><span>เริ่ม</span><b>{thTime(r.started_at)} น.</b></div>
                ) : (
                  <button type="button" className="btn work-btn start" disabled={!!busy || rl || otherRunning} onClick={() => void onTimer(r.id, 'start')}>▶ เริ่มจับเวลา</button>
                )}
                {!r.started_at ? (
                  <button type="button" className="btn work-btn end" disabled>■ หยุดจับเวลา</button>
                ) : r.ended_at ? (
                  <div className="work-stamp end"><span>หยุด</span><b>{thTime(r.ended_at)} น.</b></div>
                ) : (
                  <button type="button" className="btn work-btn end" disabled={!!busy || rl} onClick={() => void onTimer(r.id, 'end')}>■ หยุดจับเวลา</button>
                )}
              </div>
            </>
          ) : (
            <>
              <span className="note">เวลาในร้าน</span>
              <b className="mono sl-clock" role="timer" aria-live="off">{clock(sec)}</b>
              <span className="note">
                {!r.started_at ? 'ยังไม่ได้เริ่มจับเวลา'
                  : r.ended_at ? `เริ่ม ${thTime(r.started_at)} – หยุด ${thTime(r.ended_at)} น. · ${inStore(sec)}`
                    : `เริ่มเมื่อ ${thTime(r.started_at)} น. · กำลังจับเวลา`}
              </span>
              {!r.started_at && (
                <button type="button" className="btn sl-big" disabled={!!busy || rl || otherRunning} onClick={() => void onTimer(r.id, 'start')}>▶ เริ่มจับเวลาในร้าน</button>
              )}
              {r.started_at && !r.ended_at && (
                <button type="button" className="btn sl-big dark" disabled={!!busy || rl} onClick={() => void onTimer(r.id, 'end')}>■ หยุดจับเวลา</button>
              )}
            </>
          )}
          {!rl && otherRunning && !(r.started_at && !r.ended_at) && (
            <span className="sl-wait">ยังจับเวลาร้านที่ {runIdx + 1} อยู่</span>
          )}
          {r.ended_at && (
            <button type="button" className="btn ghost" disabled={!!busy || rl || otherRunning} onClick={() => void onTimer(r.id, 'resume')}>กดหยุดผิด จับเวลาต่อ</button>
          )}
        </div>

        {safetyBox}

        <StoreInfo key={r.id} r={r} disabled={!!busy || rl} onSaved={merge} />

        <div className="sl-equip">
          <h3 className="flush">รูปอุปกรณ์ ก่อน / หลัง</h3>
          {EQUIPMENT.map((g) => (
            <div key={g.name} className="sl-equip-row">
              <b>{g.name}</b>
              <div className="sl-equip-pair">
                {([['ก่อน', g.before], ['หลัง', g.after]] as const).map(([label, slot]) => photoCell(r, slot, label, rl, zoomTo))}
              </div>
            </div>
          ))}
        </div>
        {!r.cancel && cancelBox(r, n)}
        {lightbox}
      </section>
    );
  }

  /* ---------- today's stores ---------- */
  return (
    <section className="panel sl">
      {input}
      <div className="row spread">
        <div>
          <h2 className="flush">ร้านค้าวันนี้ · {day.check.plate}</h2>
          {day.work?.shipment_no && (
            <span className="note">รอบที่ {day.work.round_no ?? 1} · Shipment <b className="mono">{day.work.shipment_no}</b> · </span>
          )}
          <span className="note">{rows.length ? `${rows.length} ร้าน` : 'ยังไม่มีร้าน'}</span>
        </div>
        <RefreshButton onRefresh={reload} />
      </div>

      {workNotice}
      <button type="button" className="btn sl-add" disabled={!!busy || locked || runIdx >= 0} onClick={() => camera({ kind: 'add' })}>
        <span className="ii" aria-hidden><CameraIcon /></span>{busy === 'add' ? 'กำลังบันทึก…' : 'เพิ่มร้านค้า'}
      </button>
      {!locked && runIdx >= 0 && (
        <p className="sl-wait">ยังจับเวลาร้านที่ {runIdx + 1} อยู่</p>
      )}

      {rows.length > 0 && (
        <ol className="sl-list">
          {rows.map((r, i) => {
            const sec = secondsIn(r, now);
            return (
              <li key={r.id} className={`sl-li${r.cancel ? ' cancelled' : ''}`}>
                <button type="button" className="sl-item" onClick={() => setOpenId(r.id)} aria-label={`เปิดร้านที่ ${i + 1}`}>
                  <span className="sl-thumb">{r.url ? <img src={r.url} alt="" loading="lazy" /> : <span className="note">ยังไม่มีรูปหน้าร้าน</span>}</span>
                  <span className="sl-info">
                    <b>ร้านที่ {i + 1}</b>
                    <span>ถึงร้าน <b className="mono">{r.time}</b> น. · <span className="note">โดย {r.by}</span></span>
                    <span className="sl-chips">
                      {r.cancel && <span className="sl-chip cancel">ยกเลิก · {cancelText(r.cancel)}</span>}
                      <span className={`sl-chip ${r.started_at && !r.ended_at ? 'live' : r.ended_at ? 'done' : ''}`}>
                        {!r.started_at ? 'ยังไม่จับเวลา' : r.ended_at ? `ในร้าน ${inStore(sec)}`
                          : FEATURES.workStamp ? `● เริ่ม ${thTime(r.started_at)} น.` : `● กำลังจับเวลา ${clock(sec)}`}
                      </span>
                      {FEATURES.storeSafety && !r.cancel && <span className={`sl-chip ${safetyCount(r) ? 'done' : ''}`}>วางกรวย {safetyCount(r)} รูป</span>}
                      <span className={`sl-chip ${equipCount(r) === 4 ? 'done' : ''}`}>รูปอุปกรณ์ {equipCount(r)}/4</span>
                      {r.store_type && <span className="sl-chip">{storeTypeName(r.store_type as StoreType)}</span>}
                      {r.cases !== null && <span className="sl-chip">{r.cases} ลัง</span>}
                    </span>
                  </span>
                  <span className="sl-go" aria-hidden>›</span>
                </button>
                {r.cancel ? cancelBox(r, i + 1) : (
                  <div className="sl-actions">{frontButton(r)}{cancelBox(r, i + 1)}</div>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {lightbox}
    </section>
  );
}

/** ประเภทร้าน + จำนวนลังที่ต้องส่ง (above the equipment photos); saved with one button */
function StoreInfo({ r, disabled, onSaved }: { r: StorePhoto; disabled: boolean; onSaved: (r: StorePhoto) => void }) {
  const toast = useToast();
  const [type, setType] = useState(r.store_type ?? '');
  const [cases, setCases] = useState(r.cases === null ? '' : String(r.cases));
  const [saving, setSaving] = useState(false);
  // a teammate saved it on another phone: show the new values (unless this phone is in the middle of typing)
  const savedType = r.store_type ?? '', savedCases = r.cases === null ? '' : String(r.cases);
  const dirty = type !== savedType || cases.trim() !== savedCases;
  useEffect(() => { if (!dirty) { setType(savedType); setCases(savedCases); } }, [savedType, savedCases]); // eslint-disable-line react-hooks/exhaustive-deps
  const casesOk = cases.trim() === '' || /^\d{1,6}$/.test(cases.trim());

  async function save() {
    if (!casesOk) { toast('จำนวนลังต้องเป็นตัวเลข'); return; }
    setSaving(true);
    try {
      onSaved(await saveStoreInfo(r.id, { store_type: type || null, cases: cases.trim() === '' ? null : Number(cases.trim()) }));
      toast('บันทึกข้อมูลร้านแล้ว');
    } catch (e) {
      toast('บันทึกไม่สำเร็จ: ' + errMsg(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="sl-info-form">
      <h3 className="flush">ข้อมูลร้าน</h3>
      <div className="sl-info-fields">
        <label>ประเภทร้าน
          <select value={type} disabled={disabled || saving} onChange={(e) => setType(e.target.value)}>
            <option value="">— เลือกประเภทร้าน —</option>
            {STORE_TYPES.map((t) => <option key={t.code} value={t.code}>{t.name}</option>)}
          </select>
        </label>
        <label>จำนวนลังที่ต้องส่ง
          <input inputMode="numeric" placeholder="เช่น 25" value={cases} disabled={disabled || saving}
            onChange={(e) => setCases(e.target.value.replace(/[^0-9]/g, '').slice(0, 6))} />
        </label>
      </div>
      <button type="button" className="btn" disabled={disabled || saving || !dirty || !casesOk} onClick={() => void save()}>
        {saving ? 'กำลังบันทึก…' : dirty ? 'บันทึกข้อมูลร้าน' : 'บันทึกแล้ว'}
      </button>
    </div>
  );
}

/**
 * "ยกเลิกร้าน": a button that opens a short form (reason + note) — no pop-up; once cancelled, a banner with "กดผิด".
 * In the list the button sits next to ถ่ายใหม่; inside a store it is at the bottom.
 */
function StoreCancelBox({ r, n, disabled, onChanged }: { r: StorePhoto; n: number; disabled: boolean; onChanged: (r: StorePhoto) => void }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const noteNeeded = reason === 'other';
  const ok = !!reason && (!noteNeeded || note.trim().length > 0);
  const close = () => { setOpen(false); setReason(''); setNote(''); };

  async function send(fn: () => Promise<StorePhoto>, done: string) {
    setSaving(true);
    try {
      onChanged(await fn());
      toast(done);
      close();
    } catch (e) {
      toast('ไม่สำเร็จ: ' + errMsg(e));
    } finally {
      setSaving(false);
    }
  }

  if (r.cancel) {
    return (
      <div className="sl-cancelled" role="status">
        <span><b>ยกเลิกร้านที่ {n}</b> · {cancelText(r.cancel)} <span className="note">· {r.cancel.time} น. โดย {r.cancel.by}</span></span>
        <ConfirmButton className="btn ghost sm" disabled={disabled || saving} confirmText="แตะอีกครั้งเพื่อกลับมาส่งร้านนี้"
          onConfirm={() => void send(() => uncancelStore(r.id), `ร้านที่ ${n} กลับมาอยู่ในรายการส่งแล้ว`)}>กดผิด กลับมาส่งร้านนี้</ConfirmButton>
      </div>
    );
  }
  if (!open) {
    return <button type="button" className="btn ghost sm sl-del" disabled={disabled} onClick={() => setOpen(true)}>ยกเลิกร้าน</button>;
  }
  return (
    <div className="sl-cancel-form">
      <b>ยกเลิกร้านที่ {n}: เลือกเหตุผล</b>
      <div className="sl-reasons" role="radiogroup" aria-label="เหตุผลที่ยกเลิกร้าน">
        {CANCEL_REASONS.map((x) => (
          <button key={x.code} type="button" role="radio" aria-checked={reason === x.code}
            className={`sl-reason${reason === x.code ? ' on' : ''}`} disabled={saving} onClick={() => setReason(x.code)}>{x.name}</button>
        ))}
      </div>
      <textarea rows={2} maxLength={200} value={note} disabled={saving} onChange={(e) => setNote(e.target.value)}
        placeholder={noteNeeded ? 'พิมพ์เหตุผล (ต้องกรอก)' : 'รายละเอียดเพิ่มเติม (ไม่บังคับ)'} aria-label="รายละเอียดเหตุผล" />
      <div className="row">
        <button type="button" className="btn sl-cancel-go" disabled={!ok || saving || disabled}
          onClick={() => void send(() => cancelStore(r.id, reason, note.trim()), `ยกเลิกร้านที่ ${n} แล้ว`)}>{saving ? 'กำลังบันทึก…' : 'ยืนยันยกเลิกร้าน'}</button>
        <button type="button" className="btn ghost" disabled={saving} onClick={close}>ไม่ยกเลิก</button>
      </div>
    </div>
  );
}
