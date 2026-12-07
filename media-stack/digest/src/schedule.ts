/** When the digest is due. Days and hours are local to the configured time zone; timestamps are UTC epoch seconds. */

interface LocalParts {
  y: number;
  m: number;
  d: number;
  h: number;
  min: number;
  /** ISO weekday: 1 = Monday ... 7 = Sunday. */
  weekday: number;
}

const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
const fmtCache = new Map<string, Intl.DateTimeFormat>();

function localParts(tz: string, tsSec: number): LocalParts {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
    });
    fmtCache.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(tsSec * 1000)).map((x) => [x.type, x.value]));
  const n = (k: string) => Number(p[k] ?? 0);
  return { y: n("year"), m: n("month"), d: n("day"), h: n("hour"), min: n("minute"), weekday: WEEKDAYS[p["weekday"] ?? ""] ?? 1 };
}

/** UTC epoch seconds of a local wall-clock time. */
function localToUtc(tz: string, date: Date, hour: number): number {
  const guess = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), hour) / 1000;
  const offsetAt = (ts: number) => {
    const p = localParts(tz, ts);
    return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min) / 1000 - Math.floor(ts / 60) * 60;
  };
  let ts = guess - offsetAt(guess);
  ts = guess - offsetAt(ts); // second pass settles DST edges
  return ts;
}

/** The most recent send time at or before now: one of `days` at `hour`, local time. */
export function lastDueSlot(tz: string, days: number[], hour: number, nowSec: number): number {
  const today = localParts(tz, nowSec);
  for (let back = 0; back <= 7; back++) {
    const date = new Date(Date.UTC(today.y, today.m - 1, today.d - back));
    const weekday = ((date.getUTCDay() + 6) % 7) + 1;
    if (!days.includes(weekday)) continue;
    const slot = localToUtc(tz, date, hour);
    if (slot <= nowSec) return slot;
  }
  throw new Error("no send day configured");
}

/** "Tuesday 3 December" in the configured zone. */
export function fmtDay(tz: string, tsSec: number): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "long", day: "numeric", month: "long" }).format(new Date(tsSec * 1000));
}
