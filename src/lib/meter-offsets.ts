import type { Meter, MeterOffsetValues } from "./types";

export const TARIFF_NUMBERS = [1, 2, 3, 4] as const;
export type TariffNumber = (typeof TARIFF_NUMBERS)[number];

export interface TariffValues {
  tariff1Kwh: number;
  tariff2Kwh?: number;
  tariff3Kwh?: number;
  tariff4Kwh?: number;
}

export type TariffOffsets = MeterOffsetValues;

const kwhKey = (n: TariffNumber) => `tariff${n}Kwh` as const;
export const offsetKey = (n: TariffNumber) => `tariff${n}OffsetKwh` as const;

const round2 = (v: number) => Math.round(v * 100) / 100;

export function getOffset(source: TariffOffsets | undefined, n: TariffNumber): number {
  const v = source?.[offsetKey(n)];
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

export function hasOffsets(source: TariffOffsets | undefined): boolean {
  return TARIFF_NUMBERS.some((n) => getOffset(source, n) !== 0);
}

export function formatOffset(v: number): string {
  return `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(2)}`;
}

// Adds the meter's per-tariff offsets to the raw values and records the offset
// applied on each tariff, so raw = value - offset can always be recovered.
export function applyMeterOffsets<T extends TariffValues>(values: T, meter: Meter | undefined): T & TariffOffsets {
  const result: Record<string, unknown> = { ...(values as object) };
  for (const n of TARIFF_NUMBERS) {
    delete result[offsetKey(n)];
    const raw = values[kwhKey(n)];
    const offset = getOffset(meter, n);
    if (raw === undefined || offset === 0) continue;
    result[kwhKey(n)] = round2(raw + offset);
    result[offsetKey(n)] = offset;
  }
  return result as T & TariffOffsets;
}

export const MAX_OFFSET_KWH = 1_000_000;
export const LARGE_OFFSET_KWH = 10_000;
const MAX_REGISTER = 65535;
export const registerKey = (n: TariffNumber) => `meterT${n}Register` as const;

// Checks offset and register fields of a meter create/update body and rounds offsets
// to 2 dp in place. null means "clear". Returns an error message, or null if valid.
export function normalizeMeterInput(body: Record<string, unknown>): string | null {
  for (const n of TARIFF_NUMBERS) {
    const v = body[offsetKey(n)];
    if (v === undefined || v === null) continue;
    if (typeof v !== "number" || !Number.isFinite(v)) return `T${n} offset must be a number`;
    if (Math.abs(v) > MAX_OFFSET_KWH) return `T${n} offset must be between -${MAX_OFFSET_KWH.toLocaleString("en-GB")} and ${MAX_OFFSET_KWH.toLocaleString("en-GB")} kWh`;
    body[offsetKey(n)] = round2(v);
  }
  for (const n of TARIFF_NUMBERS) {
    const v = body[registerKey(n)];
    if (v === undefined || v === null) continue;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > MAX_REGISTER) {
      return `T${n} register must be a whole number from 0 to ${MAX_REGISTER}`;
    }
  }
  if (body.registerUnit !== undefined && body.registerUnit !== null && body.registerUnit !== "Wh" && body.registerUnit !== "kWh") {
    return "Register unit must be Wh or kWh";
  }
  for (const [key, max, label] of CLOCK_FIELDS) {
    const v = body[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > max) {
      return `${label} must be a whole number from 0 to ${max}`;
    }
  }
  delete body.offsetHistory;
  return null;
}

const CLOCK_FIELDS: [string, number, string][] = [
  ["hourRegister", MAX_REGISTER, "Hour register"],
  ["minuteRegister", MAX_REGISTER, "Minute register"],
  ["nightRateStartHourRegister", MAX_REGISTER, "Night rate start hour register"],
  ["nightRateStartMinuteRegister", MAX_REGISTER, "Night rate start minute register"],
  ["nightRateEndHourRegister", MAX_REGISTER, "Night rate end hour register"],
  ["nightRateEndMinuteRegister", MAX_REGISTER, "Night rate end minute register"],
  ["nightRateStartHour", 23, "Night rate start hour"],
  ["nightRateStartMinute", 59, "Night rate start minute"],
  ["nightRateEndHour", 23, "Night rate end hour"],
  ["nightRateEndMinute", 59, "Night rate end minute"],
];

function nonZeroOffsets(source: TariffOffsets | undefined): TariffOffsets {
  return Object.fromEntries(
    TARIFF_NUMBERS.filter((n) => getOffset(source, n) !== 0).map((n) => [offsetKey(n), getOffset(source, n)])
  );
}

// Appends an offsetHistory entry to `after` when its offsets differ from `before`.
export function recordOffsetChange(before: Meter | undefined, after: Meter): Meter {
  if (TARIFF_NUMBERS.every((n) => getOffset(before, n) === getOffset(after, n))) return after;
  return {
    ...after,
    offsetHistory: [
      ...(before?.offsetHistory ?? []),
      { changedAt: new Date().toISOString(), from: nonZeroOffsets(before), to: nonZeroOffsets(after) },
    ],
  };
}

export function describeOffsets(source: TariffOffsets | undefined): string {
  const parts = TARIFF_NUMBERS.filter((n) => getOffset(source, n) !== 0).map(
    (n) => `T${n} ${formatOffset(getOffset(source, n))}`
  );
  return parts.length ? parts.join(", ") : "none";
}
