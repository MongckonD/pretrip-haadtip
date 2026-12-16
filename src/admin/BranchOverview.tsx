/**
 * หน้าหลัก (admin กลาง, every branch): one row per branch for a day — vehicles, checks done, waiting for approval,
 * approved, not approved, with an item ไม่ผ่าน, PPE people, work days started. Tapping a branch shows that
 * branch on every admin page (the สาขา picker at the top).
 */
import { useEffect, useState } from 'react';
import { branchSummary, type BranchDayRow } from '../lib/api';
import { errMsg, today } from '../lib/utils';
import { useMaster } from '../components/MasterContext';

export function BranchOverview({ refreshKey }: { refreshKey: number }) {
  const { setViewBranch } = useMaster();
  const [date, setDate] = useState(today());
  const [rows, setRows] = useState<BranchDayRow[] | null>(null);
  const [error, setError] = useState('');
  const [hideIdle, setHideIdle] = useState(false);

  useEffect(() => {
    let live = true;
    branchSummary(date).then((r) => { if (live) { setRows(r.rows); setError(''); } })
      .catch((e) => { if (live) setError(errMsg(e)); });
    return () => { live = false; };
  }, [date, refreshKey]);

  const idle = (r: BranchDayRow) => !r.vehicles && !r.checked && !r.ppe && !r.working;
  const shown = (rows ?? []).filter((r) => !hideIdle || !idle(r));
  const sum = (k: keyof BranchDayRow) => (rows ?? []).reduce((n, r) => n + (Number(r[k]) || 0), 0);
  const cols: [keyof BranchDayRow, string][] = [
    ['vehicles', 'รถ'], ['checked', 'ตรวจแล้ว'], ['pending', 'รออนุมัติ'], ['approved', 'อนุมัติแล้ว'],
    ['rejected', 'ไม่อนุมัติ'], ['failed', 'มีข้อไม่ผ่าน'], ['ppe', 'PPE (คน)'], ['working', 'เริ่มงาน'],
  ];

  return (
    <section className="panel bo-box">
      <div className="row spread bo-head">
        <div>
          <h2 className="flush">ภาพรวมทุกสาขา</h2>
          <span className="note">แตะชื่อสาขาเพื่อดูเฉพาะสาขานั้นในทุกหน้า</span>
        </div>
        <div className="row">
          <label className="bo-idle"><input type="checkbox" checked={hideIdle} onChange={(e) => setHideIdle(e.target.checked)} /> ซ่อนสาขาที่ยังไม่มีข้อมูล</label>
          <input type="date" aria-label="วันที่ของภาพรวม" value={date} max={today()} onChange={(e) => e.target.value && setDate(e.target.value)} />
        </div>
      </div>
      {error && <div className="form-error" role="alert">โหลดภาพรวมไม่สำเร็จ: {error}</div>}
      {!rows && !error && <div className="empty">กำลังโหลด…</div>}
      {rows && (
        <div className="bo-scroll">
          <table className="vs-tbl bo-tbl">
            <thead><tr><th>สาขา</th>{cols.map(([k, l]) => <th key={k} className="c">{l}</th>)}</tr></thead>
            <tbody>
              {shown.map((r) => (
                <tr key={r.branch_id ?? 'none'} className={idle(r) ? 'vs-none' : ''}>
                  <td>{r.branch_id === null ? <span className="note">{r.name}</span>
                    : <button type="button" className="linkish" onClick={() => setViewBranch(r.branch_id)}>{r.name}</button>}</td>
                  {cols.map(([k]) => {
                    const n = Number(r[k]) || 0;
                    const warn = n > 0 && (k === 'pending' || k === 'rejected' || k === 'failed');
                    return <td key={k} className={`c num${warn ? ` bo-${k}` : ''}`}>{n || '–'}</td>;
                  })}
                </tr>
              ))}
            </tbody>
            <tfoot><tr><th>รวม</th>{cols.map(([k]) => <th key={k} className="c num">{sum(k)}</th>)}</tr></tfoot>
          </table>
        </div>
      )}
    </section>
  );
}
