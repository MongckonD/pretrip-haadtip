/**
 * Time activities → บันทึกเวลาการทำงาน (/time-activities/work): the work clock of today's vehicle team:
 *   1. vehicle / D-Man (from today's vehicle check) and "เริ่มการทำงาน" — the press is the start time
 *   2. end of the day: live timer and "จบงาน / หยุดเวลาทำงาน"
 * Start and end are stamped by the server (trip_activities.work_started_at / work_ended_at), one record per round (shipment):
 * after "จบงาน" of a round, a new เลข Shipment added on the vehicle check page makes the next round ready to start.
 */
import { useCallback, useEffect, useState } from 'react';
import { ConfirmButton } from '../components/ConfirmButton';
import { BranchArrival, MoneyHandover } from '../components/MoneyHandover';
import { ReturnMileage } from '../components/ReturnMileage';
import { FEATURES } from '../lib/features';
import { RefreshButton } from '../components/RefreshButton';
import { ReadOnlyField, thaiDay, useNow } from '../components/Fields';
import { useMaster } from '../components/MasterContext';
import { CheckPicker, NoCheckYet, useTodayChecks } from '../components/TodayChecks';
import { useToast } from '../components/Toast';
import { deleteTripActivity, endWork, listTripActivities, startWork } from '../lib/api';
import type { TripActivity } from '../lib/types';
import { errMsg, today } from '../lib/utils';

const pad = (n: number) => String(n).padStart(2, '0');
/** 3725 s → "01:02:05" */
const hms = (sec: number) => `${pad(Math.floor(sec / 3600))}:${pad(Math.floor(sec / 60) % 60)}:${pad(sec % 60)}`;
/** 495 min → "8 ชม. 15 นาที" */
const hoursText = (min: number) => (min >= 60 ? `${Math.floor(min / 60)} ชม. ${min % 60} นาที` : `${min} นาที`);

/** re-render every second while `on` (for the running work timer) */
function useTick(on: boolean) {
  const [, setT] = useState(0);
  useEffect(() => {
    if (!on) return;
    const t = window.setInterval(() => setT((x) => x + 1), 1000);
    return () => window.clearInterval(t);
  }, [on]);
}

export function TimeActivitiesPage({ goVehicle }: { goVehicle?: () => void }) {
  const { nameOf } = useMaster();
  const toast = useToast();

  const now = useNow();
  const [day, setDay] = useState(today());
  useEffect(() => { if (today() !== day) setDay(today()); }, [now, day]);

  const { checks, check, selId, setSelId, reload: reloadChecks } = useTodayChecks(day);
  const [records, setRecords] = useState<TripActivity[]>([]);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    try { setRecords(await listTripActivities({ date: day })); }
    catch (e) { toast('โหลดข้อมูลไม่สำเร็จ: ' + errMsg(e)); }
  }, [day, toast]);
  useEffect(() => { reload(); }, [reload]);

  // the rounds (shipments) of the selected vehicle today: the newest work record, unless it ended and the next
  // round's เลข Shipment is already there → that round is ready to start (no record yet)
  const mine = check ? records.filter((r) => r.plate === check.plate).sort((a, b) => (a.round_no ?? 1) - (b.round_no ?? 1)) : [];
  const lastTrip = mine[mine.length - 1];
  const ships = check?.shipments ?? [];
  const nextShip = lastTrip?.work_ended_at ? ships.find((s) => s.round === (lastTrip.round_no ?? 1) + 1) : undefined;
  const trip = nextShip ? undefined : lastTrip;
  const round = trip ? (trip.round_no ?? 1) : nextShip ? nextShip.round : 1;
  const shipNo = trip ? trip.shipment_no : nextShip ? nextShip.no : ships.find((s) => s.round === 1)?.no;
  const running = !!trip && !trip.work_ended_at;
  // the running clock is shown only in the old layout (workStamp: time stamps only, no ticking)
  useTick(running && !FEATURES.workStamp);
  // store timer: the server refuses "จบงาน" while a store timer still runs — its message stays on screen
  const [endBlocked, setEndBlocked] = useState('');
  // เลขไมล์กลับถึงสาขา saved? (switch returnMileage: needed before "จบงาน")
  const [hasMileage, setHasMileage] = useState(false);
  const needMileage = FEATURES.returnMileage && !hasMileage;
  useEffect(() => setEndBlocked(''), [check?.plate]);

  async function start() {
    if (!check) return;
    setBusy(true);
    try { await startWork(check.plate); toast(`เริ่มจับเวลาการทำงานรอบที่ ${round} แล้ว`); await Promise.all([reload(), reloadChecks()]); }
    catch (e) { toast('เริ่มการทำงานไม่สำเร็จ: ' + errMsg(e)); }
    finally { setBusy(false); }
  }

  async function finish() {
    if (!trip) return;
    setBusy(true);
    setEndBlocked('');
    try { await endWork(trip.id); toast('จบงานแล้ว บันทึกเวลาทำงานเรียบร้อย'); await Promise.all([reload(), reloadChecks()]); }
    catch (e) {
      const m = errMsg(e);
      if (m.includes('จับเวลาร้าน')) setEndBlocked(m);
      toast('จบงานไม่สำเร็จ: ' + m);
    }
    finally { setBusy(false); }
  }

  /** DEV ONLY (development build only, never on the live site): delete today's work record so "เริ่มการทำงาน" can be tested again */
  async function clearWork() {
    if (!trip) return;
    setBusy(true);
    try { await deleteTripActivity(trip.id); toast('ล้างเวลาแล้ว กด "เริ่มการทำงาน" ใหม่ได้'); await reload(); }
    catch (e) { toast('ล้างเวลาไม่สำเร็จ: ' + errMsg(e)); }
    finally { setBusy(false); }
  }

  if (checks === null) return <div className="empty">กำลังโหลด…</div>;
  // "รีเฟรช": a teammate may have started / ended the work, or checked the vehicle, on another phone
  const refresh = () => Promise.all([reloadChecks(), reload()]);
  if (!checks.length) return <NoCheckYet title="บันทึกก่อนออกงาน" then="" goVehicle={goVehicle} onRefresh={refresh} />;

  return (
    <>
      {/* box 1: vehicle + D-Man, and the start of work */}
      <section className="panel">
        <div className="row spread head-row">
          <h2 className="flush">บันทึกก่อนออกงาน</h2>
          <RefreshButton onRefresh={refresh} />
        </div>
        <CheckPicker checks={checks} selId={selId} onPick={setSelId} />
        {(shipNo || round > 1) && (
          <div className="ship-now" role="status">
            <span>รอบที่ <b>{round}</b></span>
            <span>Shipment <b className="mono">{shipNo || '–'}</b></span>
            {mine.length > 1 || nextShip ? <span className="note">วันนี้ {Math.max(mine.length, round)} รอบ</span> : null}
          </div>
        )}
        <div className="form-head">
          <div className="fields c4">
            <ReadOnlyField label="วันที่" value={thaiDay(now)} />
            <ReadOnlyField label="เวลาเริ่มงาน" value={trip ? `${trip.start_time} น.` : '–'} />
            <ReadOnlyField label="ทะเบียนรถ" value={check?.plate ?? '–'} />
            <ReadOnlyField label="D-Man" value={check ? nameOf(check.dman_id) : '–'} />
          </div>
        </div>
        {FEATURES.workStamp ? (
          <>
            {/* workStamp: start and end side by side, each a time stamp once pressed */}
            <div className="work-stamps">
              {trip ? (
                <div className="work-stamp start"><span>เริ่มงาน</span><b>{trip.start_time} น.</b></div>
              ) : (
                <button className="btn work-btn start" type="button" disabled={busy || !check} onClick={start}>▶ เริ่มการทำงาน</button>
              )}
              {!trip ? (
                <button className="btn work-btn end" type="button" disabled>■ จบการทำงาน</button>
              ) : trip.work_ended_at ? (
                <div className="work-stamp end"><span>จบงาน</span><b>{trip.end_time} น.</b></div>
              ) : (
                <ConfirmButton className="btn work-btn end" disabled={busy || needMileage} onConfirm={finish}
                  confirmText="แตะอีกครั้งเพื่อจบงาน (แก้ไขไม่ได้)">■ จบการทำงาน</ConfirmButton>
              )}
            </div>
            {trip && !trip.work_ended_at && needMileage && (
              <div className="st-locked" role="note"><span><b>ยังจบงานไม่ได้</b> บันทึกเลขไมล์กลับถึงสาขาก่อน</span></div>
            )}
            {endBlocked && (
              <div className="st-locked" role="alert">
                <span><b>ยังจบงานไม่ได้</b> {endBlocked} (ที่หน้า "บันทึกเวลาร้านค้า")</span>
              </div>
            )}
          </>
        ) : trip ? (
          <div className="work-started">▶ เริ่มการทำงานแล้วเมื่อ <b>{trip.start_time} น.</b></div>
        ) : (
          <button className="btn work-btn start" type="button" disabled={busy || !check} onClick={start}>
            ▶ เริ่มการทำงาน
          </button>
        )}
        {trip?.work_ended_at && !nextShip && (
          <div className="note ship-next">
            มีส่งรอบต่อไปวันนี้? เพิ่มเลข Shipment รอบที่ {round + 1} ที่หน้า "ตรวจรถ"
            {goVehicle && <button className="btn ghost sm" type="button" onClick={goVehicle}>ไปหน้าตรวจรถ</button>}
          </div>
        )}
        {/* DEV ONLY (development build): wipe today's start / end to test again — never shown on the live site */}
        {import.meta.env.DEV && trip && (
          <div className="st-dev work-reset" role="note">
            <span><b>โหมดพัฒนา</b> · ล้างเวลาเริ่มงาน / จบงานของรถ {check?.plate} วันนี้ เพื่อทดสอบใหม่</span>
            <ConfirmButton disabled={busy} onConfirm={clearWork}>ล้างเวลา</ConfirmButton>
          </div>
        )}
      </section>

      {/* box 2: end of the day — stop the work clock (old layout only; workStamp puts the end button in box 1) */}
      {!FEATURES.workStamp && <section className="panel">
        <h2>บันทึกตอนจบงาน</h2>
        {!trip ? (
          <>
            <p className="note flush-note">ยังไม่ได้เริ่มการทำงาน กด "เริ่มการทำงาน" ก่อน</p>
            <button className="btn work-btn end" type="button" disabled>■ จบงาน / หยุดเวลาทำงาน</button>
          </>
        ) : !trip.work_ended_at ? (
          <>
            <div className="work-timer" role="timer" aria-live="off">
              <span>เวลาทำงาน</span>
              <b>{hms(Math.max(0, Math.floor((Date.now() - Date.parse(trip.work_started_at)) / 1000)))}</b>
              <span>เริ่มเมื่อ {trip.start_time} น.</span>
            </div>
            {needMileage && (
              <div className="st-locked" role="note">
                <span><b>ยังจบงานไม่ได้</b> บันทึกเลขไมล์กลับถึงสาขาก่อน</span>
              </div>
            )}
            {endBlocked && (
              <div className="st-locked" role="alert">
                <span><b>ยังจบงานไม่ได้</b> {endBlocked} (ที่หน้า "บันทึกเวลาร้านค้า")</span>
              </div>
            )}
            {/* tap twice (never a pop-up: some browsers block them and answer "no" silently) */}
            <ConfirmButton className="btn work-btn end" disabled={busy || needMileage} onConfirm={finish}
              confirmText="แตะอีกครั้งเพื่อจบงาน (แก้ไขไม่ได้)">■ จบงาน / หยุดเวลาทำงาน</ConfirmButton>
          </>
        ) : (
          <div className="work-done">
            <div><span>เริ่มงาน</span><b>{trip.start_time} น.</b></div>
            <div><span>จบงาน</span><b>{trip.end_time} น.</b></div>
            <div className="total"><span>เวลาทำงานรวม</span><b>{hoursText(trip.work_minutes ?? 0)}</b></div>
          </div>
        )}
      </section>}

      {/* box 3: time stamp when the money is handed over at the branch (staging only for now) */}
      {FEATURES.moneyHandover && FEATURES.branchArrival && <BranchArrival trip={trip} />}
      {FEATURES.returnMileage && <ReturnMileage key={trip?.id ?? 'none'} trip={trip} onChange={setHasMileage} />}
      {FEATURES.moneyHandover && <MoneyHandover trip={trip} />}
    </>
  );
}
