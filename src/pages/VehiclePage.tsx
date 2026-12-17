import { isMyCheck } from '../components/TodayChecks';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { notifyVehicleCheckChanged } from '../components/CheckStatus';
import { useMe } from '../components/Auth';
import { FEATURES } from '../lib/features';
import { useMaster } from '../components/MasterContext';
import { EmployeeSelect, PlateInput, ReadOnlyField, Seg, fromIso, thaiClock, thaiDay, useNow, useSignedUrls } from '../components/Fields';
import { ConfirmButton } from '../components/ConfirmButton';
import { CheckCircleIcon, HourglassIcon, XCircleIcon } from '../components/Icons';
import { RefreshButton } from '../components/RefreshButton';
import { useToast } from '../components/Toast';
import { addShipment, isTestMode, listVehicleInspections, removePhotos, saveVehicleInspection, uploadPhoto } from '../lib/api';
import { shrinkImage } from '../lib/image';
import type { VehicleForm, VehicleInspection, VehResult } from '../lib/types';
import { countBy, errMsg, nowTime, pad2, today } from '../lib/utils';

// ผ่าน / ไม่ผ่าน only (N/A removed). ไม่ผ่าน opens a note (required) + photo (optional) for that item.
const VEH_OPTS = [
  { v: 1 as VehResult, label: 'ผ่าน', cls: 'p' as const },
  { v: 2 as VehResult, label: 'ไม่ผ่าน', cls: 'f' as const },
];

const blankForm = (keep?: Partial<VehicleForm>): VehicleForm => ({
  id: null, date: today(), time: nowTime(), dman: '', h1: '', h2: '', h3: '', shipment: '',
  plate: '', mileage: '', note: '', results: {}, photos: {}, defects: {}, ...keep,
});

/** a sent check back into the form (to fix it after ไม่อนุมัติ) */
const formFrom = (r: VehicleInspection): VehicleForm => ({
  id: r.id, date: r.inspect_date, time: (r.inspect_time ?? '').slice(0, 5),
  dman: r.dman_id, h1: r.helper1_id ?? '', h2: r.helper2_id ?? '', h3: r.helper3_id ?? '',
  shipment: r.shipments?.find((s) => s.round === 1)?.no ?? '',
  plate: r.plate, mileage: r.mileage == null ? '' : String(r.mileage), note: r.note ?? '',
  results: Object.fromEntries(Object.entries(r.results ?? {}).map(([k, v]) => [Number(k), v])) as VehicleForm['results'],
  photos: { ...(r.photos ?? {}) },
  defects: Object.fromEntries(Object.entries(r.defects ?? {}).map(([k, d]) => [Number(k), { note: d.note, photo: d.photo }])),
});


/**
 * Draft of the form, so nothing is lost when the user leaves the tab (or reloads) before sending:
 * localStorage per account and per check ('new' or the id of a sent check being fixed); only today's draft is used.
 */
const draftKey = (userId: string | undefined, checkId: string | null | undefined) => `veh-draft-v1:${userId ?? '-'}:${checkId ?? 'new'}`;
interface Draft { f: VehicleForm; fresh: string[] }
function readDraft(key: string): Draft | null {
  try {
    const d = JSON.parse(localStorage.getItem(key) ?? 'null') as Draft | null;
    return d && d.f?.date === today() ? d : null;
  } catch { return null; }
}
const writeDraft = (key: string, d: Draft | null) => {
  try { if (d) localStorage.setItem(key, JSON.stringify(d)); else localStorage.removeItem(key); } catch { /* storage unavailable */ }
};
/** something was filled in (an untouched form is not worth keeping) */
const hasInput = (f: VehicleForm) => !!(f.plate || f.mileage || f.shipment || f.note || f.dman || f.h1 || f.h2 || f.h3
  || Object.keys(f.results).length || Object.keys(f.photos).length);

/** sessionStorage: the sent check being fixed, so coming back to the tab reopens the fix instead of the summary */
const EDIT_KEY = 'veh-editing';
const readEdit = () => { try { return sessionStorage.getItem(EDIT_KEY); } catch { return null; } };
const writeEdit = (v: string | null) => {
  try { if (v) sessionStorage.setItem(EDIT_KEY, v); else sessionStorage.removeItem(EDIT_KEY); } catch { /* ignore */ }
};

/**
 * Vehicle-check tab. Once I have sent a check today, the tab shows its summary (pass / fail, waiting for approval)
 * — also after switching tabs or reloading — instead of a blank form; from the summary the team goes on to PPE (goPpe).
 * Rules (the server and the database enforce them too): one vehicle a day per person (no "ตรวจรถคันอื่น"; the sent
 * check can be fixed), the mileage every time, and every check item answered before sending.
 */
export function VehiclePage({ goPpe }: { goPpe?: () => void }) {
  const me = useMe();
  const toast = useToast();
  // undefined = still loading; null = show the form
  const [summary, setSummary] = useState<VehicleInspection | null | undefined>(undefined);
  // a sent check being fixed (after ไม่อนุมัติ, or before it is approved)
  const [editing, setEditing] = useState<VehicleInspection | null>(null);

  useEffect(() => {
    let alive = true;
    listVehicleInspections({ date: today() }).then((list) => {
      if (!alive) return;
      // the team's check: one I saved, or one where I am the D-Man / a helper (same rule as PPE and work time)
      const mine = list.filter((r) => isMyCheck(me, r))
        .sort((a, b) => (b.updated_at ?? b.inspect_time ?? '').localeCompare(a.updated_at ?? a.inspect_time ?? ''));
      const latest = mine[0];
      setSummary(latest ?? null);
      // was fixing a sent check when the tab was left: go back into it
      const fixing = mine.find((r) => r.id === readEdit() && !r.approved_at);
      if (fixing) setEditing(fixing); else writeEdit(null);
    }).catch(() => { if (alive) setSummary(null); });
    return () => { alive = false; };
  }, [me]);

  if (summary === undefined) return <div className="empty">กำลังโหลด…</div>;
  if (summary && !editing) {
    return (
      <CheckSummary r={summary} onPpe={goPpe}
        onEdit={summary.approved_at ? undefined : () => { writeEdit(summary.id); setEditing(summary); }}
        onRefresh={async () => {
          // fetch this check again (approved / rejected by the supervisor since it was sent?)
          try {
            const list = await listVehicleInspections({ date: summary.inspect_date });
            const now = list.find((x) => x.id === summary.id);
            if (now) setSummary(now);
            notifyVehicleCheckChanged();
          } catch (e) { toast('โหลดข้อมูลไม่สำเร็จ: ' + errMsg(e)); }
        }} />
    );
  }
  return (
    <VehicleForm key={editing?.id ?? 'new'} initial={editing ? formFrom(editing) : undefined}
      onCancelEdit={editing ? () => { writeEdit(null); setEditing(null); } : undefined}
      onSaved={(r) => {
        writeEdit(null); setEditing(null); setSummary(r); notifyVehicleCheckChanged();
        // switch ppeFirst: the check goes to the admin after the crew's PPE, so go straight on to PPE (not when PPE is done already)
        if (FEATURES.ppeFirst && goPpe && r && r.ppe_done !== true) goPpe();
      }} />
  );
}

function VehicleForm({ onSaved: setSummary, initial, onCancelEdit }: {
  onSaved: (r: VehicleInspection | null) => void; initial?: VehicleForm; onCancelEdit?: () => void;
}) {
  const { checkItems, photoSlots, activeEmployees } = useMaster();
  const toast = useToast();
  const items = checkItems.filter((i) => i.active);
  const total = items.length;

  const me = useMe();
  // a new check starts with the logged-in person as D-Man (can still be changed)
  const mine = me?.employee_id && activeEmployees.some((e) => e.id === me.employee_id) ? me.employee_id : '';
  const dKey = draftKey(me?.id, initial?.id);
  // what was filled in before leaving the tab comes back (photos already uploaded included)
  const [restored] = useState(() => readDraft(dKey));
  const [f, setF] = useState<VehicleForm>(() => restored?.f ?? initial ?? blankForm({ dman: mine }));
  // today's records: not shown on this page, only used to warn before replacing a plate's earlier check
  const [records, setRecords] = useState<VehicleInspection[]>([]);
  // people already in another vehicle's team that day: not offered in the team pickers
  const busy = useMemo(() => records
    .filter((r) => r.id !== f.id && r.plate !== f.plate.trim())
    .flatMap((r) => [r.dman_id, r.helper1_id, r.helper2_id, r.helper3_id])
    .filter((x): x is string => !!x), [records, f.id, f.plate]);
  const [saving, setSaving] = useState(false);
  // this plate already has today's check: the first press of "บันทึก" warns, the second one replaces it (no pop-up)
  const [replaceOk, setReplaceOk] = useState('');
  const [uploading, setUploading] = useState<string | null>(null);
  // photos uploaded in this form session but not yet saved; cleaned up when replaced/removed
  const [fresh, setFresh] = useState<Set<string>>(() => new Set(restored?.fresh ?? []));

  // keep the draft on every change; a fresh untouched new form leaves nothing behind
  const sent = useRef(false); // after sending, the draft is gone for good
  useEffect(() => {
    if (sent.current) return;
    writeDraft(dKey, initial || hasInput(f.dman === mine ? { ...f, dman: '' } : f) ? { f, fresh: [...fresh] } : null);
  }, [dKey, f, fresh, initial, mine]);
  // employee list loads after the page: fill D-Man once it is known, if the new form has none yet
  useEffect(() => {
    if (mine && !initial && !restored) setF((x) => (x.dman || x.h1 === mine || x.h2 === mine || x.h3 === mine ? x : { ...x, dman: mine }));
  }, [mine, initial, restored]);

  /** start over: drop what was filled in (photos uploaded in this form are removed) */
  function clearForm() {
    if (fresh.size) removePhotos([...fresh]).catch(() => {});
    setFresh(new Set());
    setF(initial ?? blankForm({ dman: mine }));
  }

  const reload = useCallback(async () => {
    try { setRecords(await listVehicleInspections({ date: f.date })); }
    catch (e) { toast('โหลดข้อมูลไม่สำเร็จ: ' + errMsg(e)); }
  }, [f.date, toast]);
  useEffect(() => { reload(); }, [reload]);

  // date + time of the check are not editable: shown live here, and the server stamps its own (Thai) time on save
  const now = useNow();
  // past midnight: move the form (and the duplicate-plate check) to the new day
  useEffect(() => { if (today() !== f.date) setF((p) => ({ ...p, date: today() })); }, [now, f.date]);

  const set = <K extends keyof VehicleForm>(k: K, v: VehicleForm[K]) => setF((p) => ({ ...p, [k]: v }));
  const done = Object.keys(f.results).length;
  const fails = countBy(f.results, 2);
  const photoCount = Object.keys(f.photos).length;

  const defectPhotos = Object.values(f.defects).flatMap((d) => (d.photo ? [d.photo] : []));
  const formUrls = useSignedUrls([...Object.values(f.photos), ...defectPhotos]);

  function setResult(no: number, v: VehResult | undefined) {
    // leaving ไม่ผ่าน: the item's note and photo are no longer needed
    if (v !== 2) dropFresh(f.defects[no]?.photo ?? undefined);
    setF((p) => {
      const r = { ...p.results };
      if (v === undefined) delete r[no]; else r[no] = v;
      const d = { ...p.defects };
      if (v !== 2) delete d[no];
      return { ...p, results: r, defects: d };
    });
  }

  function setAllPass() {
    defectPhotos.forEach((p) => dropFresh(p));
    setF((p) => ({ ...p, results: Object.fromEntries(items.map((i) => [i.item_no, 1 as VehResult])), defects: {} }));
  }

  const setDefectNote = (no: number, note: string) =>
    setF((p) => ({ ...p, defects: { ...p.defects, [no]: { photo: p.defects[no]?.photo ?? null, note } } }));

  async function onDefectPhoto(no: number, file: File | undefined) {
    if (!file) return;
    // the photo is named after the vehicle: choose it first
    if (!f.plate.trim()) { document.getElementById('v-plate')?.focus(); return toast('เลือกทะเบียนรถก่อนถ่ายรูป'); }
    setUploading(`item-${no}`);
    try {
      const path = await uploadPhoto(await shrinkImage(file), f.date, f.plate.trim(), `item${pad2(no)}`);
      dropFresh(f.defects[no]?.photo ?? undefined);
      setFresh((s) => new Set(s).add(path));
      setF((p) => ({ ...p, defects: { ...p.defects, [no]: { note: p.defects[no]?.note ?? '', photo: path } } }));
      toast('อัปโหลดรูปแล้ว');
    } catch (e) {
      toast('อัปโหลดรูปไม่สำเร็จ: ' + errMsg(e));
    } finally {
      setUploading(null);
    }
  }

  function removeDefectPhoto(no: number) {
    dropFresh(f.defects[no]?.photo ?? undefined);
    setF((p) => ({ ...p, defects: { ...p.defects, [no]: { note: p.defects[no]?.note ?? '', photo: null } } }));
  }

  function dropFresh(path: string | undefined) {
    if (path && fresh.has(path)) {
      removePhotos([path]).catch(() => {});
      setFresh((s) => { const n = new Set(s); n.delete(path); return n; });
    }
  }

  async function onPhoto(slot: string, file: File | undefined) {
    if (!file) return;
    if (!f.plate.trim()) { document.getElementById('v-plate')?.focus(); return toast('เลือกทะเบียนรถก่อนถ่ายรูป'); }
    setUploading(slot);
    try {
      const path = await uploadPhoto(await shrinkImage(file), f.date, f.plate.trim(), slot);
      dropFresh(f.photos[slot]);
      setFresh((s) => new Set(s).add(path));
      setF((p) => ({ ...p, photos: { ...p.photos, [slot]: path } }));
      toast('อัปโหลดรูปแล้ว');
    } catch (e) {
      toast('อัปโหลดรูปไม่สำเร็จ: ' + errMsg(e));
    } finally {
      setUploading(null);
    }
  }

  function removeSlot(slot: string) {
    dropFresh(f.photos[slot]);
    setF((p) => { const ph = { ...p.photos }; delete ph[slot]; return { ...p, photos: ph }; });
  }

  async function save() {
    if (!f.dman || !f.plate.trim()) return toast('เลือก D-Man และทะเบียนรถก่อน');
    const crew = [f.dman, f.h1, f.h2, f.h3].filter(Boolean);
    if (me && me.role !== 'admin' && !(me.employee_id && crew.includes(me.employee_id))) return toast('คุณต้องเป็น D-Man หรือ Helper ของรถคันนี้');
    if (new Set(crew).size !== crew.length) return toast('D-Man และ Helper ต้องเป็นคนละคนกัน');
    // the mileage every time; every item answered (first send and every fix)
    if (!f.mileage.trim()) { document.getElementById('v-mileage')?.focus(); return toast('กรอกเลขไมล์ก่อนส่ง'); }
    if (!(f.shipment ?? '').trim()) { document.getElementById('v-shipment')?.focus(); return toast('กรอกเลข Shipment ก่อนส่ง'); }
    if (!/^\d{1,20}$/.test(f.shipment.trim())) { document.getElementById('v-shipment')?.focus(); return toast('เลข Shipment ใช้ได้เฉพาะตัวเลข'); }
    const missing = items.filter((it) => f.results[it.item_no] === undefined).map((it) => it.item_no);
    if (missing.length) {
      document.getElementById(`check-${missing[0]}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      return toast(`ยังไม่ได้ตรวจ ${missing.length} ข้อ (ข้อ ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ' …' : ''})`);
    }
    const noNote = Object.entries(f.results).filter(([k, v]) => v === 2 && !f.defects[Number(k)]?.note.trim()).map(([k]) => k);
    if (noNote.length) {
      document.getElementById(`defect-${noNote[0]}`)?.focus();
      return toast(`ระบุหมายเหตุของข้อที่ไม่ผ่าน: ข้อ ${noNote.join(', ')}`);
    }
    if (!/^\d{1,7}$/.test(f.mileage.trim())) { document.getElementById('v-mileage')?.focus(); return toast('เลขไมล์ต้องเป็นตัวเลข'); }
    const dup = records.find((r) => r.plate === f.plate.trim() && r.id !== f.id);
    if (dup && replaceOk !== dup.id) {
      setReplaceOk(dup.id);
      return toast(`ทะเบียน ${dup.plate} มีบันทึกของวันนี้แล้ว · กดบันทึกอีกครั้งเพื่อแทนที่`);
    }
    setSaving(true);
    try {
      const id = await saveVehicleInspection({ ...f, date: today(), time: nowTime() });
      sent.current = true;
      writeDraft(dKey, null);
      setFresh(new Set());
      setF(blankForm({ date: f.date, dman: f.dman, h1: f.h1, h2: f.h2, h3: f.h3 }));
      toast('ส่งข้อมูลการตรวจรถแล้ว');
      // show the result of what was just sent (as stored by the server)
      try {
        const list = await listVehicleInspections({ date: today() });
        setRecords(list);
        setSummary(list.find((r) => r.id === id) ?? null);
      } catch {
        setSummary(null);
        reload();
      }
    } catch (e) {
      toast('บันทึกไม่สำเร็จ: ' + errMsg(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="panel">
      <h2>{f.id ? `แก้ไขการตรวจรถ ${f.plate}` : 'ตรวจรถประจำวัน'}</h2>
      <div className="form-head">
        <div className="field-group">ข้อมูลรถ</div>
        <div className="fields c4">
          <ReadOnlyField label="วันที่" value={thaiDay(now)} />
          <ReadOnlyField label="เวลาตรวจ" value={thaiClock(now)} />
          <label>ทะเบียนรถ<PlateInput id="v-plate" value={f.plate} onChange={(v) => set('plate', v)} /></label>
          <label><span>เลขไมล์ <em className="req">*</em></span><input id="v-mileage" inputMode="numeric" placeholder="เช่น 125000" value={f.mileage} onChange={(e) => set('mileage', e.target.value)} /></label>
        </div>
        <div className="fields c4">
          {/* เลข Shipment = the delivery round (รอบบิล): required, digits only; round 2+ is added after "จบงาน" of the round before */}
          <label><span>เลข Shipment <em className="req">*</em></span>
            <input id="v-shipment" inputMode="numeric" autoComplete="off" placeholder="ตัวเลขเท่านั้น" maxLength={20}
              value={f.shipment ?? ''} onChange={(e) => set('shipment', e.target.value.replace(/\D/g, ''))} /></label>
        </div>
        <div className="field-group">ทีมงาน</div>
        <div className="fields c4 team">
          <label>D-Man<EmployeeSelect value={f.dman} onChange={(v) => set('dman', v)} blank="เลือกผู้ตรวจ" exclude={[f.h1, f.h2, f.h3, ...busy]} /></label>
          <label>Helper 1<EmployeeSelect value={f.h1} onChange={(v) => set('h1', v)} blank="ไม่มี" exclude={[f.dman, f.h2, f.h3, ...busy]} /></label>
          <label>Helper 2<EmployeeSelect value={f.h2} onChange={(v) => set('h2', v)} blank="ไม่มี" exclude={[f.dman, f.h1, f.h3, ...busy]} /></label>
          <label>Helper 3<EmployeeSelect value={f.h3} onChange={(v) => set('h3', v)} blank="ไม่มี" exclude={[f.dman, f.h1, f.h2, ...busy]} /></label>
        </div>
      </div>

      <div className="row spread section-head">
        <b>รายการตรวจ <span className="mono">{done}/{total}</span>{done < total && <span className="note"> · ต้องตรวจครบทุกข้อ</span>}</b>
        <button className="btn ghost sm" type="button" onClick={setAllPass}>ผ่านทั้งหมด</button>
      </div>
      <div className="prog" aria-hidden="true"><i style={{ width: `${total ? (done / total) * 100 : 0}%` }} /></div>
      <div className="checks">
        {items.map((it) => {
          const failed = f.results[it.item_no] === 2;
          const d = f.defects[it.item_no];
          const busy = uploading === `item-${it.item_no}`;
          return (
            <div id={`check-${it.item_no}`} className={`check${failed ? ' failed' : ''}`} key={it.item_no}>
              <div><span className="n">{pad2(it.item_no)}</span><span className="t">{it.name}</span></div>
              <div className="h">{it.hint}</div>
              <Seg label={`ข้อ ${it.item_no}`} value={f.results[it.item_no]} options={VEH_OPTS}
                onChange={(v) => setResult(it.item_no, v)} />
              {failed && (
                <div className="defect">
                  <label>
                    <span>หมายเหตุ (ระบุข้อบกพร่อง) <em className="req">*</em></span>
                    <textarea id={`defect-${it.item_no}`} rows={2} maxLength={500} value={d?.note ?? ''}
                      placeholder="เช่น ยางหน้าซ้ายสึก ดอกยางเหลือน้อย"
                      onChange={(e) => setDefectNote(it.item_no, e.target.value)} />
                  </label>
                  <div className="defect-photo">
                    <div className="box">
                      {d?.photo && formUrls[d.photo] ? <img src={formUrls[d.photo]} alt={`รูปข้อ ${it.item_no}`} />
                        : busy ? 'กำลังอัปโหลด…' : d?.photo ? 'กำลังโหลด…' : 'ถ่ายรูปข้อบกพร่อง'}
                      <input type="file" accept="image/*" capture="environment" aria-label={`ถ่ายรูปข้อ ${it.item_no}`}
                        disabled={uploading !== null}
                        onChange={(e) => { onDefectPhoto(it.item_no, e.target.files?.[0]); e.target.value = ''; }} />
                    </div>
                    {d?.photo && <button type="button" className="btn danger sm" onClick={() => removeDefectPhoto(it.item_no)}>ลบรูป</button>}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="section-head"><b>ภาพถ่ายรถ</b> <span className="note mono">{photoCount}/{photoSlots.length}</span>
        {!f.plate.trim() && <span className="note"> · เลือกทะเบียนรถก่อน แล้วจึงถ่ายรูปได้</span>}</div>
      <div className="shots">
        {photoSlots.map((s) => {
          const path = f.photos[s.code];
          return (
            <div className="shot" key={s.code}>
              <span>{s.name}</span>
              <div className="box">
                {path && formUrls[path] ? <img src={formUrls[path]} alt={`ภาพ${s.name}`} /> :
                  uploading === s.code ? 'กำลังอัปโหลด…' : path ? 'กำลังโหลด…' : f.plate.trim() ? 'ถ่ายรูป / เลือกรูป' : 'เลือกทะเบียนรถก่อน'}
                <input type="file" accept="image/*" capture="environment" aria-label={`รูป${s.name}`}
                  disabled={uploading !== null || !f.plate.trim()}
                  onChange={(e) => { onPhoto(s.code, e.target.files?.[0]); e.target.value = ''; }} />
              </div>
              {path && <button type="button" className="btn danger sm" onClick={() => removeSlot(s.code)}>ลบรูป</button>}
            </div>
          );
        })}
      </div>

      <div className="row spread mt">
        <span className={`note ${fails ? 'fail-text' : ''}`}>
          {fails ? `พบ ${fails} ข้อไม่ผ่าน ผลตรวจ: ไม่ผ่าน` : done ? 'ผลตรวจ: ผ่าน' : ''}
        </span>
        <div className="row">
          {!f.id && hasInput(f) && (
            <ConfirmButton className="btn ghost" disabled={saving || uploading !== null} onConfirm={clearForm}
              confirmText="แตะอีกครั้งเพื่อล้างทั้งฟอร์ม">ล้างฟอร์ม</ConfirmButton>
          )}
          {onCancelEdit && <button className="btn ghost" type="button" disabled={saving}
            onClick={() => { writeDraft(dKey, null); sent.current = true; onCancelEdit(); }}>ยกเลิกการแก้ไข</button>}
          <button className="btn" type="button" disabled={saving || uploading !== null} onClick={save}>
            {saving ? 'กำลังบันทึก…'
              : replaceOk && records.some((r) => r.id === replaceOk && r.plate === f.plate.trim()) ? 'บันทึกแทนที่ของเดิม'
              : f.id ? 'ส่งข้อมูลที่แก้ไขอีกครั้ง' : 'บันทึกการตรวจ'}
          </button>
        </div>
      </div>
    </section>
  );
}

/** Shown right after sending a vehicle check: what was recorded and that it now waits for review/approval. */
function CheckSummary({ r, onPpe, onEdit, onRefresh }: {
  r: VehicleInspection; onPpe?: () => void; onEdit?: () => void; onRefresh: () => Promise<void>;
}) {
  const { checkItems, photoSlots, nameOf } = useMaster();
  // the same "รีเฟรช" button as every other page
  const refreshBtn = <RefreshButton className="sum-refresh" onRefresh={onRefresh} />;
  const total = checkItems.filter((i) => i.active).length;
  const itemName = new Map(checkItems.map((i) => [i.item_no, i.name]));
  const failed = Object.entries(r.results ?? {}).filter(([, v]) => v === 2).map(([k]) => ({
    no: k, name: itemName.get(Number(k)) ?? `ข้อ ${k}`, note: r.defects?.[k]?.note ?? '', photo: r.defects?.[k]?.photo ?? null,
  }));
  const urls = useSignedUrls(failed.flatMap((d) => (d.photo ? [d.photo] : [])));
  const approved = !!r.approved_at;
  const verdict = r.fail_count > 0 ? { cls: 'f', text: 'ไม่ผ่าน' }
    : r.filled_count < total ? { cls: 'x', text: 'ตรวจไม่ครบ' } : { cls: 'p', text: 'ผ่าน' };
  const when = `${fromIso(r.inspect_date).toLocaleDateString('th-TH', { day: 'numeric', month: 'short', year: 'numeric' })}`
    + (r.inspect_time ? ` · ${r.inspect_time.slice(0, 5)} น.` : '');
  const crew = [r.helper1_id, r.helper2_id, r.helper3_id].filter(Boolean).map((h) => nameOf(h)).join(', ');

  return (
    <section className="panel sum">
      {r.rejected_at ? (
        <div className="sum-status bad" role="status">
          <span className="sum-icon" aria-hidden="true"><XCircleIcon /></span>
          <div>
            <b>ไม่อนุมัติ</b>
            <span>เหตุผล: {r.reject_reason || '—'}</span>
            <span className="sum-status-hint">กด "แก้ไขการตรวจคันนี้" แก้แล้วส่งใหม่</span>
          </div>
          {refreshBtn}
        </div>
      ) : (
        <div className={`sum-status ${approved ? 'ok' : 'wait'}`} role="status">
          <span className="sum-icon" aria-hidden="true">{approved ? <CheckCircleIcon /> : <HourglassIcon />}</span>
          <div>
            <b>{approved ? 'อนุมัติแล้ว' : r.ppe_done === false ? 'ยังไม่ได้ตรวจ PPE' : 'ส่งข้อมูลแล้ว · รอการตรวจสอบ / รอการอนุมัติ'}</b>
            {!approved && r.ppe_done === false && <span>ตรวจ PPE ให้ครบทีมก่อน แล้วจึงส่งให้หัวหน้าอนุมัติ</span>}
            {approved && <span>หัวหน้าตรวจสอบและอนุมัติแล้ว</span>}
          </div>
          {refreshBtn}
        </div>
      )}

      <h2 className="sum-title">สรุปผลการตรวจรถ <span className={`pill ${verdict.cls}`}>ผลตรวจ: {verdict.text}</span></h2>
      <dl className="sum-meta">
        <dt>ทะเบียนรถ</dt><dd>{r.plate}</dd>
        <dt>วันที่ / เวลา</dt><dd>{when}</dd>
        <dt>D-Man</dt><dd>{nameOf(r.dman_id)}</dd>
        {crew && <><dt>Helper</dt><dd>{crew}</dd></>}
      </dl>

      <ShipmentRounds r={r} onAdded={onRefresh} />

      <div className="sum-counts">
        <div className="sum-count pass"><b>{r.pass_count}</b><span>Pass · ผ่าน</span></div>
        <div className="sum-count fail"><b>{r.fail_count}</b><span>Fail · ไม่ผ่าน</span></div>
        <div className="sum-count"><b>{r.filled_count}/{total}</b><span>ข้อที่ตรวจ</span></div>
        <div className="sum-count"><b>{r.photo_count}/{photoSlots.length}</b><span>ภาพถ่ายรถ</span></div>
      </div>

      {failed.length > 0 && (
        <>
          <h3 className="sum-sub">ข้อที่ไม่ผ่าน ({failed.length})</h3>
          <ul className="defect-list">
            {failed.map((d) => (
              <li key={d.no}>
                <div className="defect-text"><b>{d.no}. {d.name}</b>{d.note && <span>{d.note}</span>}</div>
                {d.photo && urls[d.photo] && <img src={urls[d.photo]} alt={`รูป${d.name}`} />}
              </li>
            ))}
          </ul>
        </>
      )}

      <div className="sum-actions">
        {r.rejected_at && onEdit && <button className="btn" onClick={onEdit}>แก้ไขการตรวจคันนี้</button>}
        {onPpe && <button className={`btn ${r.rejected_at ? 'ghost' : ''}`} onClick={onPpe}>ตรวจ PPE ของทีมต่อ</button>}
        {!r.rejected_at && onEdit && <button className="btn ghost" onClick={onEdit}>แก้ไขการตรวจคันนี้</button>}
      </div>
    </section>
  );
}

/**
 * เลข Shipment of each round today, and "เพิ่มรอบส่งใหม่" once the last round has ended (จบงาน):
 * a second delivery the same day is a whole new round (its own shipment, work start / end, stores, mileage).
 */
function ShipmentRounds({ r, onAdded }: { r: VehicleInspection; onAdded: () => Promise<void> }) {
  const toast = useToast();
  const [no, setNo] = useState('');
  const [busy, setBusy] = useState(false);
  if (isTestMode) return null;
  const rounds = r.shipments ?? [];
  const last = rounds[rounds.length - 1];
  const isToday = r.inspect_date === today();
  // a new round may be added only after the last round was started and ended
  const canAdd = isToday && !!last?.ended;

  async function add() {
    if (!/^\d{1,20}$/.test(no)) return toast('เลข Shipment ใช้ได้เฉพาะตัวเลข');
    setBusy(true);
    try {
      const s = await addShipment(r.plate, no);
      toast(`เพิ่มรอบที่ ${s.round_no} แล้ว · ไปกด "เริ่มการทำงาน" ที่หน้าบันทึกก่อนออกงาน`);
      setNo('');
      await onAdded();
    } catch (e) { toast('เพิ่มรอบส่งไม่สำเร็จ: ' + errMsg(e)); }
    finally { setBusy(false); }
  }

  const state = (s: (typeof rounds)[number]) => (s.ended ? 'จบงานแล้ว' : s.started ? 'กำลังทำงาน' : 'ยังไม่เริ่มงาน');
  return (
    <div className="ship-box">
      <h3 className="sum-sub">รอบส่ง (Shipment)</h3>
      {rounds.length ? (
        <ul className="ship-list">
          {rounds.map((s) => (
            <li key={s.round}>
              <span className="ship-round">รอบ {s.round}</span>
              <b className="mono">{s.no}</b>
              <span className={`pill ${s.ended ? 'p' : s.started ? 'x' : ''}`}>{state(s)}</span>
            </li>
          ))}
        </ul>
      ) : <p className="note flush-note">ยังไม่มีเลข Shipment · กด "แก้ไขการตรวจคันนี้" แล้วกรอกเลข Shipment</p>}
      {canAdd ? (
        <div className="ship-add">
          <label><span>เลข Shipment รอบที่ {(last?.round ?? 0) + 1}</span>
            <input inputMode="numeric" autoComplete="off" placeholder="ตัวเลขเท่านั้น" maxLength={20}
              value={no} onChange={(e) => setNo(e.target.value.replace(/\D/g, ''))} /></label>
          <button className="btn" type="button" disabled={busy || !no} onClick={add}>+ เพิ่มรอบส่งใหม่</button>
        </div>
      ) : isToday && last && !last.started ? (
        <p className="note flush-note">รอบที่ {last.round}: กด "เริ่มการทำงาน" ที่หน้าบันทึกก่อนออกงาน (เมนู Time)</p>
      ) : isToday && last && !last.ended && (
        <p className="note flush-note">มีส่งรอบต่อไป? จบงานรอบที่ {last.round} ก่อน แล้วกลับมาเพิ่มเลข Shipment รอบใหม่ที่นี่</p>
      )}
    </div>
  );
}
