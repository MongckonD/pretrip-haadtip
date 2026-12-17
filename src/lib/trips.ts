import type { TripActivity } from './types';

/**
 * Shipment rounds (migration 0043): a vehicle may work 2+ rounds a day, one work record each.
 * Pages that count a vehicle's (or a crew's) work DAY merge the rounds first:
 *   start = first round's start; end = last round's end (none while a round still runs);
 *   minutes = the finished rounds added up (the time between rounds is not work time);
 *   id = the running round (for "จบงานแทน"), otherwise the last one.
 */
export function mergeRounds(trips: TripActivity[]): TripActivity[] {
  const by = new Map<string, TripActivity[]>();
  for (const t of trips) {
    const k = `${t.activity_date}|${t.plate}`;
    by.set(k, [...(by.get(k) ?? []), t]);
  }
  return [...by.values()].map((list) => {
    if (list.length === 1) return list[0];
    const rs = [...list].sort((a, b) => (a.round_no ?? 1) - (b.round_no ?? 1));
    const first = rs[0], last = rs[rs.length - 1];
    const running = rs.find((t) => !t.work_ended_at);
    const done = rs.filter((t) => t.work_ended_at);
    return {
      ...last,
      id: (running ?? last).id,
      start_time: first.start_time, work_started_at: first.work_started_at,
      end_time: running ? null : last.end_time, work_ended_at: running ? null : last.work_ended_at,
      work_minutes: done.length ? done.reduce((s, t) => s + (t.work_minutes ?? 0), 0) : null,
      round_no: last.round_no, shipment_no: rs.map((t) => t.shipment_no).filter(Boolean).join(', ') || null,
    };
  });
}
