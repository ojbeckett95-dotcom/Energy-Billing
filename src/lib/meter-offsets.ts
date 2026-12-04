import type { Meter } from "./types";

export const TARIFF_NUMBERS = [1, 2, 3, 4] as const;
export type TariffNumber = (typeof TARIFF_NUMBERS)[number];

export interface TariffValues {
  tariff1Kwh: number;
  tariff2Kwh: number;
  tariff3Kwh?: number;
  tariff4Kwh?: number;
}

export interface TariffOffsets {
  tariff1OffsetKwh?: number;
  tariff2OffsetKwh?: number;
  tariff3OffsetKwh?: number;
  tariff4OffsetKwh?: number;
}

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
