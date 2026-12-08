import type { MeterReading, MeterReadingFailure } from "./types";
import { TARIFF_NUMBERS } from "./meter-offsets";

const kwh = (r: Pick<MeterReading, "tariff1Kwh" | "tariff2Kwh" | "tariff3Kwh" | "tariff4Kwh">, n: number) =>
  r[`tariff${n}Kwh` as "tariff1Kwh"] as number | undefined;

/** A reading's time in ms. Dates are compared as instants, not strings, because the reading
 *  form sends local times without an offset ("2026-12-07T08:00") while the scheduler stores UTC. */
function readingTime(r: MeterReading): number {
  const t = Date.parse(r.readingDate);
  return Number.isNaN(t) ? -Infinity : t;
}

/** The meter's most recent reading, by reading date. */
export function latestReadingForMeter(readings: MeterReading[], meterId: string): MeterReading | undefined {
  let latest: MeterReading | undefined;
  for (const r of readings) {
    if (r.meterId === meterId && (!latest || readingTime(r) > readingTime(latest))) latest = r;
  }
  return latest;
}

export function sameTariffValues(a: MeterReading, b: MeterReading): boolean {
  return TARIFF_NUMBERS.every((n) => (kwh(a, n) ?? 0) === (kwh(b, n) ?? 0));
}

/** Adds a scheduler reading. When it matches the meter's latest reading, the latest one is
 *  replaced instead, so an idle meter keeps a single, up-to-date reading. Readings that
 *  were entered by hand, have notes, are billed or archived are never replaced, and neither is the meter's
 *  first reading (with no bill yet, it is where the first billing period starts) or a reading in
 *  `billEndpointIds` (a bill's opening or closing reading, even if its billed link was cleared). */
export function addAutoReading(
  readings: MeterReading[],
  reading: MeterReading,
  billEndpointIds: ReadonlySet<string> = new Set(),
): { readings: MeterReading[]; replaced: boolean } {
  const latest = reading.meterId ? latestReadingForMeter(readings, reading.meterId) : undefined;
  const replaceable = latest
    && latest.readMethod === "modbus"
    && !latest.notes
    && !latest.billedInBillId
    && !latest.archived
    && !billEndpointIds.has(latest.id)
    && readingTime(latest) <= readingTime(reading)
    && sameTariffValues(latest, reading)
    && readings.some((r) => r.meterId === reading.meterId && r.id !== latest.id);
  if (!replaceable) return { readings: [...readings, reading], replaced: false };
  return { readings: [...readings.filter((r) => r.id !== latest.id), reading], replaced: true };
}

/** A tariff reading above this many times the previous one is treated as suspicious... */
export const SUSPICIOUS_JUMP_FACTOR = 10;
/** ...when it also rose by more than this many kWh (so small, young meters aren't flagged). */
export const SUSPICIOUS_JUMP_MIN_KWH = 1000;
const DECREASE_TOLERANCE_KWH = 0.01;

/** Returns why `next` looks wrong compared with the meter's previous reading
 *  (a register went down, or jumped far beyond the last value), or null when it looks fine. */
export function checkReadingSanity(previous: MeterReading | undefined, next: MeterReading): string | null {
  const invalid = TARIFF_NUMBERS.filter((n) => {
    const v = kwh(next, n);
    return v !== undefined && !Number.isFinite(v);
  });
  if (invalid.length) return invalid.map((n) => `T${n} is not a number (${kwh(next, n)})`).join("; ");
  if (!previous) return null;
  const problems: string[] = [];
  for (const n of TARIFF_NUMBERS) {
    const before = kwh(previous, n);
    const after = kwh(next, n);
    if (before === undefined || after === undefined) continue;
    if (after < before - DECREASE_TOLERANCE_KWH) {
      problems.push(`T${n} went down from ${before} to ${after} kWh`);
    } else if (before > 0 && after > before * SUSPICIOUS_JUMP_FACTOR && after - before > SUSPICIOUS_JUMP_MIN_KWH) {
      problems.push(`T${n} jumped from ${before} to ${after} kWh`);
    }
  }
  return problems.length ? problems.join("; ") : null;
}

/** Merges this run's failures into the stored list: one entry per meter, with how many
 *  times in a row it failed and when that started. Meters that read successfully are dropped. */
export function mergeMeterFailures(
  existing: MeterReadingFailure[],
  failures: Array<Pick<MeterReadingFailure, "meterId" | "meterName" | "error">>,
  recoveredMeterIds: Iterable<string>,
  timestamp: string,
): MeterReadingFailure[] {
  const byMeter = new Map<string, MeterReadingFailure>();
  for (const f of [...existing].sort((a, b) => a.timestamp.localeCompare(b.timestamp))) {
    const prev = byMeter.get(f.meterId);
    byMeter.set(f.meterId, prev
      ? { ...f, count: (prev.count ?? 1) + (f.count ?? 1), firstFailedAt: prev.firstFailedAt ?? prev.timestamp }
      : { ...f, count: f.count ?? 1, firstFailedAt: f.firstFailedAt ?? f.timestamp });
  }
  for (const id of recoveredMeterIds) byMeter.delete(id);
  for (const f of failures) {
    const prev = byMeter.get(f.meterId);
    byMeter.set(f.meterId, {
      ...f,
      timestamp,
      count: (prev?.count ?? 0) + 1,
      firstFailedAt: prev?.firstFailedAt ?? timestamp,
    });
  }
  return [...byMeter.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp)).slice(-50);
}

/** Like Promise.all over `items`, but with at most `limit` calls of `fn` running at once. */
export async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
