/**
 * Settings → "สาขา" (admin กลาง only): the branch list with code, name, on / off, and how many switched-on
 * vehicles, employees and admins each has. Code and name are edited in place (saved when the box is left);
 * a new branch is added at the bottom. Rows link to a branch by its id, so a new code or name breaks nothing.
 */
import { useCallback, useEffect, useState } from 'react';
import { createBranch, listBranches, updateBranch, type BranchList, type BranchRow } from '../lib/api';
import { errMsg } from '../lib/utils';
import { ActiveSwitch, CfgHead } from './CfgUi';
import { PinIcon } from './Icons';
import { useMaster } from './MasterContext';
import { useToast } from './Toast';

/** header names of the "สาขา" column in import files (employees and vehicles) */
export const BRANCH_ALIASES = ['สาขา', 'ชื่อสาขา', 'รหัสสาขา', 'branch', 'branchname', 'branchcode', 'site', 'plant'];

const codeIn = (v: string) => v.toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 20);

export function BranchesPanel() {
  const master = useMaster();
  const toast = useToast();
  const [data, setData] = useState<BranchList | null>(null);
  const [rows, setRows] = useState<BranchRow[]>([]);
  const [add, setAdd] = useState({ code: '', name: '' });

  const load = useCallback(async () => {
    try { const d = await listBranches(); setData(d); setRows(d.rows); }
    catch (e) { toast('โหลดรายการสาขาไม่สำเร็จ: ' + errMsg(e)); }
  }, [toast]);
  // counts follow the vehicle / employee lists (moves, imports)
  useEffect(() => { void load(); }, [load, master.employees, master.vehicles]);

  async function run(fn: () => Promise<void>, ok: string) {
    try { await fn(); toast(ok); }
    catch (e) { toast('บันทึกไม่สำเร็จ: ' + errMsg(e)); }
    // new master data → the branch names in the other boxes and the header; the counts above load again with it
    await master.reload();
  }

  const edit = (id: number, patch: Partial<BranchRow>) => setRows((l) => l.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  function save(r: BranchRow) {
    const orig = data?.rows.find((x) => x.id === r.id);
    if (!orig || (orig.code === r.code && orig.name === r.name.trim())) return;
    if (!r.code || !r.name.trim()) { edit(r.id, { code: orig.code, name: orig.name }); return toast('รหัสและชื่อสาขาว่างไม่ได้'); }
    void run(() => updateBranch(r.id, { code: r.code, name: r.name.trim() }), `บันทึกสาขา${r.name.trim()}แล้ว`);
  }
  function addBranch() {
    if (!add.code || !add.name.trim()) return toast('กรอกรหัสและชื่อสาขาก่อน');
    void run(async () => { await createBranch({ code: add.code, name: add.name.trim() }); setAdd({ code: '', name: '' }); },
      `เพิ่มสาขา${add.name.trim()}แล้ว`);
  }

  const on = rows.filter((r) => r.active).length;
  const un = data?.unassigned;
  return (
    <section className="panel cfg-box branch-box">
      <CfgHead icon={<PinIcon />} title="สาขา" count={data ? `${on}/${rows.length} ใช้งาน` : undefined}
        sub="รหัสและชื่อแก้ได้ในช่องเลย · ตัวเลขคือรถ / พนักงาน / ผู้ดูแลที่เปิดใช้งาน" />
      {un && (un.vehicles > 0 || un.employees > 0) && (
        <p className="branch-warn" role="status">
          ยังไม่ระบุสาขา: รถ {un.vehicles} คัน · พนักงาน {un.employees} คน — เลือกสาขาในกล่องพนักงาน / ทะเบียนรถ หรือนำเข้าไฟล์ที่มีคอลัมน์ "สาขา"
        </p>
      )}
      {!data ? <div className="empty">กำลังโหลด…</div> : (
        <div className="cfg-table">
          <div className="cfg-row br cfg-th" aria-hidden><span>รหัส</span><span>ชื่อสาขา</span><span className="num">รถ</span><span className="num">พนักงาน</span><span className="num">ผู้ดูแล</span><span>สถานะ</span></div>
          {rows.map((r) => (
            <div className={`cfg-row br ${r.active ? '' : 'off'}`} key={r.id}>
              <input className="mono" aria-label={`รหัสสาขา ${r.name}`} value={r.code} maxLength={20}
                onChange={(e) => edit(r.id, { code: codeIn(e.target.value) })} onBlur={() => save(r)} />
              <input aria-label={`ชื่อสาขา ${r.name}`} value={r.name} maxLength={60}
                onChange={(e) => edit(r.id, { name: e.target.value })} onBlur={() => save(r)} />
              <span className="num" title="รถที่เปิดใช้งาน">{r.vehicles}</span>
              <span className="num" title="พนักงานที่เปิดใช้งาน">{r.employees}</span>
              <span className={`num ${r.active && r.admins === 0 ? 'branch-none' : ''}`} title="ผู้ดูแลระบบของสาขานี้">{r.admins || (r.active ? 'ยังไม่มี' : 0)}</span>
              <div className="row cfg-state">
                <ActiveSwitch on={r.active} label={`สถานะสาขา ${r.name}`}
                  onToggle={() => void run(() => updateBranch(r.id, { active: !r.active }), r.active ? `ปิดสาขา${r.name}แล้ว` : `เปิดสาขา${r.name}แล้ว`)} />
              </div>
            </div>
          ))}
        </div>
      )}
      <div className="cfg-add">
        <b className="cfg-add-title">เพิ่มสาขาใหม่</b>
        <div className="cfg-row br-new">
          <input className="mono" aria-label="รหัสสาขาใหม่" placeholder="รหัส เช่น B20" value={add.code}
            onChange={(e) => setAdd({ ...add, code: codeIn(e.target.value) })} />
          <input aria-label="ชื่อสาขาใหม่" placeholder="ชื่อสาขา" value={add.name} maxLength={60}
            onChange={(e) => setAdd({ ...add, name: e.target.value })} />
          <button className="btn sm" onClick={addBranch} disabled={!add.code || !add.name.trim()}>＋ เพิ่ม</button>
        </div>
      </div>
    </section>
  );
}

/** "หาดใหญ่" pick list for a branch column: admin กลาง only (admin สาขา: their branch is fixed) */
export function BranchSelect({ value, onChange, label, allowNone = true }: {
  value: number | null | undefined; onChange: (id: number | null) => void; label: string; allowNone?: boolean;
}) {
  const { branchList } = useMaster();
  const v = value ?? null;
  return (
    <select aria-label={label} value={v === null ? '' : String(v)} onChange={(e) => onChange(e.target.value ? Number(e.target.value) : null)}>
      {allowNone && <option value="">ยังไม่ระบุ</option>}
      {branchList.filter((b) => b.active || b.id === v).map((b) => (
        <option key={b.id} value={b.id}>{b.name}{b.active ? '' : ' (ปิดอยู่)'}</option>
      ))}
    </select>
  );
}

/** list filter: every branch · one branch · not given one yet */
export type BranchFilter = 'all' | 'none' | number;
export const inFilter = (f: BranchFilter, id?: number | null) => f === 'all' || (f === 'none' ? (id ?? null) === null : id === f);

export function BranchFilterSelect({ value, onChange, counts }: {
  value: BranchFilter; onChange: (f: BranchFilter) => void; counts: (f: BranchFilter) => number;
}) {
  const { branchList } = useMaster();
  return (
    <select className="branch-filter" aria-label="กรองตามสาขา" value={String(value)}
      onChange={(e) => { const x = e.target.value; onChange(x === 'all' || x === 'none' ? x : Number(x)); }}>
      <option value="all">ทุกสาขา ({counts('all')})</option>
      <option value="none">ยังไม่ระบุสาขา ({counts('none')})</option>
      {branchList.map((b) => <option key={b.id} value={b.id}>{b.name} ({counts(b.id)})</option>)}
    </select>
  );
}

/**
 * "สาขา" box in a page's search filters (admin กลาง only; admin สาขา and staff see one branch anyway → nothing).
 * Empty = every branch. The page passes the chosen id to withBranch() when it loads its data.
 */
export function BranchFilterField({ value, onChange, inline }: { value: number | null; onChange: (id: number | null) => void; inline?: boolean }) {
  const { central, branchList } = useMaster();
  if (!central) return null;
  // in a header row (month pages, licences): label and box side by side
  if (inline) return (
    <label className="month-pick">สาขา
      <select aria-label="สาขา" value={value ?? ''} onChange={(e) => onChange(e.target.value ? Number(e.target.value) : null)}>
        <option value="">ทุกสาขา</option>
        {branchList.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
      </select>
    </label>
  );
  return (
    <div className="rp-field"><span className="ro-label">สาขา</span>
      <select aria-label="ค้นหา สาขา" value={value ?? ''} onChange={(e) => onChange(e.target.value ? Number(e.target.value) : null)}>
        <option value="">— ทุกสาขา —</option>
        {branchList.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
      </select>
    </div>
  );
}
