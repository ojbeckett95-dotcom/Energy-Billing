// Reading dates are stored in the server's time zone, with its UTC offset
// ("2026-07-01T00:30:00.000+01:00"). The first 10 characters are then the reading's
// billing day on the server, in the browser too, and the offset keeps the instant exact.

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

/** The time as the server's local wall time with its UTC offset. */
export function toServerTime(date: Date): string {
  const offset = -date.getTimezoneOffset();
  const abs = Math.abs(offset);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
    + `${offset >= 0 ? "+" : "-"}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** Converts a reading date to server time. A date without an offset (the reading form's
 *  "2026-07-01T00:30", or "2026-07-01") is server local time. Undefined if it isn't a date. */
export function toServerReadingDate(value: string): string | undefined {
  const t = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00` : value);
  return Number.isNaN(t) ? undefined : toServerTime(new Date(t));
}

/** The server's local date (YYYY-MM-DD). */
export function serverDate(date: Date = new Date()): string {
  return toServerTime(date).substring(0, 10);
}

/** A reading date as an instant in ms, for ordering readings. */
export function readingTime(readingDate: string): number {
  const t = Date.parse(readingDate);
  return Number.isNaN(t) ? -Infinity : t;
}

export function compareReadingDates(a: string, b: string): number {
  const ta = readingTime(a), tb = readingTime(b);
  return ta === tb ? 0 : ta < tb ? -1 : 1;
}

/** Whether `readingDate` is between `from` and `to`, inclusive. */
export function readingDateWithin(readingDate: string, from: string, to: string): boolean {
  const t = readingTime(readingDate);
  return t >= readingTime(from) && t <= readingTime(to);
}
