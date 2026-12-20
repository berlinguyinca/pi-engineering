import { lstatSync } from "node:fs";
import { Ledger, LedgerRevisionConflictError } from "../ledger/Ledger.ts";
const clock = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "America/Los_Angeles",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
export function pacificDay(ms: number) {
  return clock.format(ms).slice(0, 10);
}
export function nightWindow(day: string) {
  if (!/^20\d\d-\d\d-\d\d$/.test(day)) throw Error("Expected Pacific date YYYY-MM-DD");
  // Both UTC offsets apply on the autumn transition. Pick the first occurrence.
  const start = [8, 9]
    .map((h) => Date.parse(`${day}T0${h}:00:00Z`))
    .find((t) => Number.isFinite(t) && clock.format(t) === `${day} 01:00`);
  if (start === undefined) throw Error("Invalid Pacific night");
  return { start, deadline: start + 15 * 60_000 };
}
export function assessNight(day: string, times: number[], now: number) {
  const { start, deadline } = nightWindow(day);
  const seen = times.filter((t) => pacificDay(t) === day && t <= now);
  const inWindow = seen.filter((t) => t >= start);
  const status =
    seen.length > 1
      ? "duplicate"
      : inWindow.length
        ? inWindow[0]! <= deadline
          ? "observed"
          : "late"
        : now < deadline
          ? "waiting"
          : "missing";
  return { day, status, observed: seen.length, deadline: new Date(deadline).toISOString() };
}
function valid(id: unknown): id is string {
  return typeof id === "string" && /^[\w][\w.:-]{0,127}$/.test(id);
}
function records(ledger: Ledger) {
  return ledger.events().map((e) => {
    const { run, room } = e.payload;
    if (
      e.type !== "nightly.observed" ||
      e.actor.type !== "system" ||
      !valid(run) ||
      !valid(room) ||
      !Number.isFinite(Date.parse(e.timestamp))
    )
      throw Error("Invalid dedicated watchdog ledger");
    return { run, room, time: Date.parse(e.timestamp), event: e.event_id };
  });
}
function regular(file: string) {
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st && !st.isFile()) throw Error("Expected regular file");
  return !!st;
}
export async function inspectNight(file: string, day: string) {
  const times = regular(file) ? records(await Ledger.create(file)).map((r) => r.time) : [];
  return assessNight(day, times, Date.now());
}
export async function recordNight(file: string, run: string, room: string) {
  if (!valid(run) || !valid(room)) throw Error("Invalid identity");
  regular(file);
  const ledger = await Ledger.create(file);
  for (let i = 0; i < 16; i++) {
    const revision = ledger.revision();
    const existing = records(ledger).find((r) => r.run === run || r.room === room);
    if (existing) {
      if (existing.run !== run || existing.room !== room) throw Error("Conflicting room or run");
      return existing.event;
    }
    try {
      return (
        await ledger.emitEvent("nightly.observed", null, { type: "system" }, { run, room }, undefined, {
          expected_revision: revision,
        })
      ).event_id;
    } catch (e) {
      if (!(e instanceof LedgerRevisionConflictError)) throw e;
    }
  }
  throw Error("Watchdog ledger contention");
}
