/**
 * Admin "ตั้งค่า" (/admin/settings): employees · vehicles · system users (+ test-mode tools).
 * Each part is its own box with a header (icon, title, count, what it is for) and the add form at the bottom.
 * Status is a green / grey switch (red is kept for delete only).
 */
import { Fragment, useEffect, useRef, useState } from 'react';
import { useMe } from '../components/Auth';
import { ActiveSwitch, CFG_PAGE, CfgHead, CfgPager } from '../components/CfgUi';
import { useMaster } from '../components/MasterContext';
import { UsersPanel } from '../components/UsersPanel';
import { BranchesPanel, BranchFilterSelect, BranchSelect, inFilter, type BranchFilter } from '../components/BranchesPanel';
import { ImportBox } from '../components/ImportEmployees';
import { TruckIcon, UserIcon } from '../components/Icons';
import { useToast } from '../components/Toast';
import { isTestMode, resetDemo, upsertEmployee, upsertVehicle } from '../lib/api';
import type { Employee, Vehicle } from '../lib/types';
import { errMsg, pad2 } from '../lib/utils';

function ConfirmAction(props: { label: string; confirm: string; onConfirm: () => void }) {
  const [ask, setAsk] = useState(false);
  return ask ? (
    <>
      <button className="btn sm" onClick={() => { setAsk(false); props.onConfirm(); }}>{props.confirm}</button>
      <button className="btn ghost sm" onClick={() => setAsk(false)}>ยกเลิก</button>
    </>
  ) : (
    <button className="btn ghost sm" onClick={() => setAsk(true)}>{props.label}</button>
  );
}

export function SettingsPage() {
  const master = useMaster();
  const me = useMe();
  const toast = useToast();
  const [emps, setEmps] = useState<Employee[]>(master.visibleEmployees);
  const [vehs, setVehs] = useState<Vehicle[]>(master.vehicles);
  const [newPlate, setNewPlate] = useState('');
  const [newType, setNewType] = useState('');
  const [empPage, setEmpPage] = useState(0);
  const [adding, setAdding] = useState(false);
  const [newEmp, setNewEmp] = useState({ code: '', name: '', role: '', branch: null as number | null });
  const [vehPage, setVehPage] = useState(0);
  const [newVehBranch, setNewVehBranch] = useState<number | null>(null);
  // สาขา: admin กลาง picks / moves branches and filters the lists; admin สาขา only ever sees their own
  const central = !!master.central;
  const [empFilter, setEmpFilter] = useState<BranchFilter>('all');
  const [vehFilter, setVehFilter] = useState<BranchFilter>('all');
  /** a move to another branch waiting for "ยืนยันย้าย" (history stays in the old branch) */
  const [move, setMove] = useState<{ kind: 'emp' | 'veh'; id: string; to: number | null } | null>(null);

  // rows the user is editing but has not saved yet: a reload from the server must not wipe what they typed
  const dirtyEmp = useRef(new Set<string>());
  const dirtyVeh = useRef(new Set<string>());

  useEffect(() => setEmps((prev) => master.visibleEmployees.map((m) =>
    dirtyEmp.current.has(m.id) ? prev.find((p) => p.id === m.id) ?? m : m)), [master.visibleEmployees]);
  // no delete: a vehicle / employee no longer used is switched off (its history stays); every vehicle is listed, on and off
  useEffect(() => setVehs((prev) => master.vehicles.map((m) =>
    dirtyVeh.current.has(m.id) ? prev.find((p) => p.id === m.id) ?? m : m)), [master.vehicles]);

  async function run(fn: () => Promise<void>, ok = 'บันทึกแล้ว') {
    try { await fn(); await master.reload(); toast(ok); }
    catch (e) { toast('บันทึกไม่สำเร็จ: ' + errMsg(e)); }
  }

  const editEmp = (i: number, patch: Partial<Employee>) => {
    dirtyEmp.current.add(emps[i].id);
    setEmps((l) => l.map((e, j) => (j === i ? { ...e, ...patch } : e)));
  };
  /** Save the whole row (code + name + role + active) as it is on screen. */
  const saveEmpRow = (e: Employee) => {
    dirtyEmp.current.delete(e.id);
    run(() => upsertEmployee(e));
  };
  const saveEmp = (i: number) => {
    const e = emps[i];
    dirtyEmp.current.delete(e.id);
    const orig = master.employees.find((x) => x.id === e.id);
    if (orig && orig.name === e.name && orig.role === e.role && (orig.code ?? '') === (e.code ?? '')) return;
    run(() => upsertEmployee(e));
  };

  /** nothing is saved until the form is filled and "บันทึก" pressed (a mis-click adds nothing) */
  function addEmp() {
    const code = newEmp.code.trim().toUpperCase();
    const name = newEmp.name.trim();
    if (!code || !name) return toast('กรอกรหัสพนักงานและชื่อ-นามสกุลก่อน');
    if (master.employees.some((e) => (e.code ?? '') === code)) return toast(`รหัสพนักงาน ${code} มีอยู่แล้ว`);
    // admin สาขา sees only their branch, so EMPnn could be taken by another branch: they get a time-based id
    const nums = master.employees.map((e) => Number(e.id.replace(/\D/g, '')) || 0);
    const id = central ? 'EMP' + pad2(Math.max(0, ...nums) + 1) : 'EMP-' + Date.now().toString(36).toUpperCase();
    run(async () => {
      await upsertEmployee({ id, name, role: newEmp.role, active: true, code, ...(central ? { branch_id: newEmp.branch } : {}) });
      setNewEmp({ code: '', name: '', role: '', branch: newEmp.branch });
      setAdding(false);
      setEmpPage(Math.floor(empView.length / CFG_PAGE)); // the new row is the last one: show its page
    }, `เพิ่ม ${name} แล้ว`);
  }

  const editVeh = (i: number, patch: Partial<Vehicle>) => {
    dirtyVeh.current.add(vehs[i].id);
    setVehs((l) => l.map((v, j) => (j === i ? { ...v, ...patch } : v)));
  };
  const saveVeh = (i: number) => {
    const v = vehs[i];
    dirtyVeh.current.delete(v.id);
    const orig = master.vehicles.find((x) => x.id === v.id);
    if (!v.plate.trim()) return toast('ทะเบียนว่างไม่ได้');
    if (orig && orig.plate === v.plate && orig.type === v.type) return;
    run(() => upsertVehicle({ ...v, plate: v.plate.trim() }));
  };

  /** switch a vehicle on / off (the server refuses to switch off a vehicle that still has stores to deliver) */
  const toggleVeh = (v: Vehicle) => {
    dirtyVeh.current.delete(v.id);
    run(() => upsertVehicle({ ...v, plate: v.plate.trim(), active: !v.active }), v.active ? `ปิดใช้งานรถ ${v.plate} แล้ว` : `เปิดใช้งานรถ ${v.plate} แล้ว`);
  };

  function addVeh() {
    if (!newPlate.trim()) return toast('กรอกทะเบียนก่อน');
    run(async () => {
      await upsertVehicle({ plate: newPlate.trim(), type: newType.trim(), active: true, ...(central ? { branch_id: newVehBranch } : {}) });
      setNewPlate(''); setNewType('');
    }, 'เพิ่มทะเบียนแล้ว');
  }

  /**
   * branch picked in a row: a row with no branch yet gets it straight away; a move between branches waits for
   * "ยืนยันย้าย" (its old records stay in the old branch)
   */
  function pickBranch(kind: 'emp' | 'veh', id: string, from: number | null | undefined, to: number | null) {
    if ((from ?? null) === to) return setMove(null);
    if ((from ?? null) === null) return doMove(kind, id, to);
    setMove({ kind, id, to });
  }
  function doMove(kind: 'emp' | 'veh', id: string, to: number | null) {
    setMove(null);
    const where = to === null ? 'ยังไม่ระบุสาขา' : `สาขา${master.branchNameOf(to)}`;
    if (kind === 'emp') {
      const e = emps.find((x) => x.id === id);
      if (!e) return;
      dirtyEmp.current.delete(id);
      run(() => upsertEmployee({ ...e, branch_id: to }), `ย้าย ${e.name || e.code} ไป${where}แล้ว`);
    } else {
      const v = vehs.find((x) => x.id === id);
      if (!v) return;
      dirtyVeh.current.delete(id);
      run(() => upsertVehicle({ ...v, plate: v.plate.trim(), branch_id: to }), `ย้ายรถ ${v.plate} ไป${where}แล้ว`);
    }
  }
  /** the yes / no strip under a row being moved */
  const moveBar = (kind: 'emp' | 'veh', id: string, from: number | null | undefined, what: string) =>
    move && move.kind === kind && move.id === id && (
      <div className="cfg-move" role="status">
        <span>ย้าย {what} จากสาขา{master.branchNameOf(from)} ไป{move.to === null ? 'ยังไม่ระบุสาขา' : `สาขา${master.branchNameOf(move.to)}`} · ประวัติเดิมยังอยู่สาขา{master.branchNameOf(from)}</span>
        <div className="row">
          <button className="btn sm" onClick={() => doMove(kind, id, move.to)}>ยืนยันย้าย</button>
          <button className="btn ghost sm" onClick={() => setMove(null)}>ยกเลิก</button>
        </div>
      </div>
    );

  // rows shown (admin กลาง: filtered by branch), each with its index in the full list (edits use that index)
  const empView = emps.map((e, i) => ({ e, i })).filter(({ e }) => inFilter(empFilter, e.branch_id));
  const vehView = vehs.map((v, i) => ({ v, i })).filter(({ v }) => inFilter(vehFilter, v.branch_id));
  const activeEmps = empView.filter(({ e }) => e.active).length;
  const activeVehs = vehView.filter(({ v }) => v.active).length;
  // 10 rows per page; the page number is clamped when the list gets shorter
  const ep = Math.min(empPage, Math.max(0, Math.ceil(empView.length / CFG_PAGE) - 1));
  const vp = Math.min(vehPage, Math.max(0, Math.ceil(vehView.length / CFG_PAGE) - 1));
  const b = central ? ' b' : '';

  return (
    <div className="two cfg-page">
      <section className="panel cfg-box">
        <div className="cfg-head-row">
          <CfgHead icon={<UserIcon />} title="พนักงาน" count={`${activeEmps}/${empView.length} ใช้งาน`} />
          {central && <BranchFilterSelect value={empFilter} onChange={(f) => { setEmpFilter(f); setEmpPage(0); setMove(null); }}
            counts={(f) => emps.filter((e) => inFilter(f, e.branch_id)).length} />}
        </div>
        <div className="cfg-table">
          <div className={`cfg-row${b} cfg-th`} aria-hidden>
            <span>รหัสพนักงาน</span><span>ชื่อ-นามสกุล</span><span>ตำแหน่ง</span>{central && <span>สาขา</span>}<span>สถานะ</span>
          </div>
          {empView.slice(ep * CFG_PAGE, ep * CFG_PAGE + CFG_PAGE).map(({ e, i }) => (<Fragment key={e.id}>
            <div className={`cfg-row${b} ${e.active ? '' : 'off'}`}>
              <input className="mono" aria-label={`รหัสพนักงาน แถวที่ ${i + 1}`} placeholder="รหัสพนักงาน" inputMode="text" autoCapitalize="characters"
                value={e.code ?? ''} maxLength={20}
                onChange={(ev) => editEmp(i, { code: ev.target.value.toUpperCase().replace(/[^A-Z0-9-]/g, '') })} onBlur={() => saveEmp(i)} />
              <input aria-label={`ชื่อ-นามสกุล แถวที่ ${i + 1}`} placeholder="ชื่อ-นามสกุล" value={e.name}
                onChange={(ev) => editEmp(i, { name: ev.target.value })} onBlur={() => saveEmp(i)} />
              <select aria-label={`ตำแหน่ง แถวที่ ${i + 1}`} value={e.role}
                onChange={(ev) => {
                  const role = ev.target.value;
                  setEmps((l) => l.map((x, j) => (j === i ? { ...x, role } : x)));
                  saveEmpRow({ ...e, role });
                }}>
                <option value="">ไม่ระบุตำแหน่ง</option>
                {[...master.roles, ...(e.role && !master.roles.includes(e.role) ? [e.role] : [])].map((r) => (
                  <option key={r} value={r}>{r}</option>
                ))}
              </select>
              {central && <BranchSelect label={`สาขา แถวที่ ${i + 1}`}
                value={move?.kind === 'emp' && move.id === e.id ? move.to : e.branch_id}
                onChange={(to) => pickBranch('emp', e.id, master.employees.find((x) => x.id === e.id)?.branch_id, to)} />}
              <div className="row cfg-state">
                <ActiveSwitch on={e.active} label={`สถานะ แถวที่ ${i + 1}`} onToggle={() => saveEmpRow({ ...e, active: !e.active })} />
              </div>
            </div>
            {moveBar('emp', e.id, e.branch_id, e.name || e.code || 'พนักงานคนนี้')}
          </Fragment>))}
          {!empView.length && <div className="empty">ไม่มีพนักงานในสาขานี้</div>}
        </div>
        <CfgPager page={ep} total={empView.length} onPage={setEmpPage} />
        <div className="cfg-add">
          {!adding ? (
            <button className="btn sm" onClick={() => {
              setAdding(true);
              // a new person starts in the branch being looked at
              if (central) setNewEmp((n) => ({ ...n, branch: typeof empFilter === 'number' ? empFilter : n.branch }));
            }}>＋ เพิ่มพนักงาน</button>
          ) : (<>
            <b className="cfg-add-title">เพิ่มพนักงานใหม่</b>
            <div className={`cfg-row cfg-new${b}`}>
              <input className="mono" aria-label="รหัสพนักงานใหม่" placeholder="รหัสพนักงาน *" maxLength={20} autoFocus
                value={newEmp.code} onChange={(ev) => setNewEmp({ ...newEmp, code: ev.target.value.toUpperCase().replace(/[^A-Z0-9-]/g, '') })} />
              <input aria-label="ชื่อ-นามสกุลใหม่" placeholder="ชื่อ-นามสกุล *" value={newEmp.name}
                onChange={(ev) => setNewEmp({ ...newEmp, name: ev.target.value })} />
              <select aria-label="ตำแหน่งใหม่" value={newEmp.role} onChange={(ev) => setNewEmp({ ...newEmp, role: ev.target.value })}>
                <option value="">ไม่ระบุตำแหน่ง</option>
                {master.roles.map((r) => <option key={r} value={r}>{r}</option>)}
              </select>
              {central && <BranchSelect label="สาขาของพนักงานใหม่" value={newEmp.branch} onChange={(id) => setNewEmp({ ...newEmp, branch: id })} />}
              <div className="row">
                <button className="btn sm" onClick={addEmp} disabled={!newEmp.code.trim() || !newEmp.name.trim()}>บันทึก</button>
                <button className="btn ghost sm" onClick={() => { setAdding(false); setNewEmp({ code: '', name: '', role: '', branch: newEmp.branch }); }}>ยกเลิก</button>
              </div>
            </div>
          </>)}
        </div>
      </section>

      <section className="panel cfg-box">
        <div className="cfg-head-row">
          <CfgHead icon={<TruckIcon />} title="ทะเบียนรถ" count={`${activeVehs}/${vehView.length} ใช้งาน`} />
          {central && <BranchFilterSelect value={vehFilter} onChange={(f) => {
            setVehFilter(f); setVehPage(0); setMove(null);
            if (typeof f === 'number') setNewVehBranch(f);
          }} counts={(f) => vehs.filter((v) => inFilter(f, v.branch_id)).length} />}
        </div>
        <div className="cfg-table">
          {vehView.length > 0 && (
            <div className={`cfg-row v${b} cfg-th`} aria-hidden><span>ทะเบียน</span><span>ประเภทรถ</span>{central && <span>สาขา</span>}<span>สถานะ</span></div>
          )}
          {vehView.length ? vehView.slice(vp * CFG_PAGE, vp * CFG_PAGE + CFG_PAGE).map(({ v, i }) => (<Fragment key={v.id}>
            <div className={`cfg-row v${b} ${v.active ? '' : 'off'}`}>
              <input aria-label="ทะเบียน" placeholder="ทะเบียน" value={v.plate}
                onChange={(ev) => editVeh(i, { plate: ev.target.value })} onBlur={() => saveVeh(i)} />
              <input aria-label="ประเภทรถ" placeholder="ประเภทรถ" value={v.type}
                onChange={(ev) => editVeh(i, { type: ev.target.value })} onBlur={() => saveVeh(i)} />
              {central && <BranchSelect label={`สาขา รถ ${v.plate}`}
                value={move?.kind === 'veh' && move.id === v.id ? move.to : v.branch_id}
                onChange={(to) => pickBranch('veh', v.id, master.vehicles.find((x) => x.id === v.id)?.branch_id, to)} />}
              <div className="row cfg-state"><ActiveSwitch on={v.active} label={`สถานะ รถ ${v.plate}`} onToggle={() => toggleVeh(v)} /></div>
            </div>
            {moveBar('veh', v.id, v.branch_id, `รถ ${v.plate}`)}
          </Fragment>)) : <div className="empty">{vehs.length ? 'ไม่มีรถในสาขานี้' : 'ยังไม่มีทะเบียนรถ'}</div>}
        </div>
        <CfgPager page={vp} total={vehView.length} onPage={setVehPage} />
        <div className="cfg-add">
          <b className="cfg-add-title">เพิ่มรถคันใหม่</b>
          <div className={`cfg-row v${b}`}>
            <input aria-label="ทะเบียนใหม่" placeholder="ทะเบียน เช่น 1กก 1234" value={newPlate} onChange={(e) => setNewPlate(e.target.value)} />
            <input aria-label="ประเภทรถใหม่" placeholder="ประเภทรถ เช่น 6 ล้อ" value={newType} onChange={(e) => setNewType(e.target.value)} />
            {central && <BranchSelect label="สาขาของรถคันใหม่" value={newVehBranch} onChange={setNewVehBranch} />}
            <button className="btn sm" onClick={addVeh}>＋ เพิ่ม</button>
          </div>
        </div>
      </section>

      {me?.role === 'admin' && <UsersPanel />}
      {(me?.role === 'admin' || isTestMode) && <ImportBox />}
      {/* the branch list is set up once (codes, names): it sits below the day-to-day boxes */}
      {central && <BranchesPanel />}

      {isTestMode && (
        <section className="panel test-panel">
          <h2>โหมดทดสอบ</h2>
          <p className="note">
            ตอนนี้ยังไม่ได้เชื่อม Cloudflare ข้อมูลทั้งหมดเก็บในเบราว์เซอร์นี้เท่านั้น (รูปถ่ายเก็บใน IndexedDB)
          </p>
          <div className="row">
            <ConfirmAction label="สร้างข้อมูลตัวอย่างใหม่" confirm="ยืนยัน ล้างแล้วสร้างใหม่"
              onConfirm={() => run(() => resetDemo(false), 'สร้างข้อมูลตัวอย่างใหม่แล้ว')} />
            <ConfirmAction label="ล้างบันทึกการตรวจทั้งหมด" confirm="ยืนยัน ล้างทั้งหมด"
              onConfirm={() => run(() => resetDemo(true), 'ล้างบันทึกแล้ว')} />
          </div>
        </section>
      )}
    </div>
  );
}
