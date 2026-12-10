// Dates and times follow the locale of the machine the app runs on: in the browser that is
// the OS locale via Electron, and on the server (PDFs, emails) the installed machine's.
// Dates ("2026-07-01") and reading dates ("2026-07-01T00:30:00.000+01:00") are shown as
// written, in the server's time zone; UTC timestamps ("...Z") in the local time zone.

const WALL_TIME = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?(?!.*Z$)/;

function toDate(value: string | number | Date): Date | null {
  const wall = typeof value === "string" ? WALL_TIME.exec(value) : null;
  if (wall) {
    const [, y, mo, d, h = "0", mi = "0"] = wall;
    return new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi));
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function formatDate(value: string | number | Date): string {
  const date = toDate(value);
  return date ? date.toLocaleDateString(undefined, { dateStyle: "short" }) : String(value);
}

export function formatDateTime(value: string | number | Date): string {
  const date = toDate(value);
  return date ? date.toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" }) : String(value);
}
