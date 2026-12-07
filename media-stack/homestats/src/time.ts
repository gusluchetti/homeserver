/** Time-zone helpers. All stored timestamps are UTC epoch seconds; days and weeks are local to the configured zone. */

export const nowSec = (): number => Math.floor(Date.now() / 1000);

interface LocalParts {
  y: number;
  m: number;
  d: number;
  h: number;
  min: number;
  /** ISO weekday: 1 = Monday ... 7 = Sunday. */
  weekday: number;
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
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
      second: "2-digit",
      weekday: "short",
    });
    fmtCache.set(tz, f);
  }
  return f;
}

const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

const pad2 = (n: number): string => String(n).padStart(2, "0");

function localParts(tz: string, tsSec: number): LocalParts {
  const p: Record<string, string | undefined> = Object.fromEntries(fmt(tz).formatToParts(new Date(tsSec * 1000)).map((x) => [x.type, x.value]));
  return { y: Number(p.year), m: Number(p.month), d: Number(p.day), h: Number(p.hour), min: Number(p.minute), weekday: WEEKDAYS[p.weekday ?? ""] ?? 1 };
}

export interface Day {
  y: number;
  m: number;
  d: number;
}

/** UTC epoch seconds of a local wall-clock time. */
export function localToUtc(tz: string, { y, m, d }: Day, h = 0): number {
  const guess = Date.UTC(y, m - 1, d, h) / 1000;
  const offsetAt = (ts: number) => {
    const p = localParts(tz, ts);
    return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min) / 1000 - Math.floor(ts / 60) * 60;
  };
  let ts = guess - offsetAt(guess);
  ts = guess - offsetAt(ts); // second pass settles DST edges
  return ts;
}

export function parseDay(s: string): Day {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error(`invalid date "${s}" (use YYYY-MM-DD)`);
  const [y = 0, m = 0, d = 0] = s.split("-").map(Number);
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) throw new Error(`invalid date "${s}"`);
  return { y, m, d };
}

/** Local calendar day (YYYY-MM-DD) of a timestamp. */
export function dayKey(tz: string, tsSec: number): string {
  const p = localParts(tz, tsSec);
  return `${p.y}-${pad2(p.m)}-${pad2(p.d)}`;
}

/** Adds whole days to a YYYY-MM-DD string (calendar arithmetic, zone independent). */
export function addDays(day: string, n: number): string {
  const { y, m, d } = parseDay(day);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** [start, end) in UTC seconds covering local days from..to inclusive. */
export function dayRange(tz: string, from: string, to = from): { start: number; end: number } {
  const start = localToUtc(tz, parseDay(from));
  const end = localToUtc(tz, parseDay(addDays(to, 1)));
  if (end <= start) throw new Error("the end date must not be before the start date");
  return { start, end };
}

/** The previous full Monday..Sunday week relative to a timestamp, as local days. */
export function previousWeek(tz: string, tsSec: number): { from: string; to: string } {
  const thisMonday = addDays(dayKey(tz, tsSec), -(localParts(tz, tsSec).weekday - 1));
  return { from: addDays(thisMonday, -7), to: addDays(thisMonday, -1) };
}

export function fmtLocal(tz: string, tsSec: number, withDate = true): string {
  const p = localParts(tz, tsSec);
  const hm = `${pad2(p.h)}:${pad2(p.min)}`;
  if (!withDate) return hm;
  const wd = Object.keys(WEEKDAYS)[p.weekday - 1];
  return `${wd} ${pad2(p.d)}/${pad2(p.m)} ${hm}`;
}

export function fmtDuration(min: number): string {
  if (min < 60) return `${Math.round(min)} min`;
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  if (h < 48) return m ? `${h} h ${m} min` : `${h} h`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}
