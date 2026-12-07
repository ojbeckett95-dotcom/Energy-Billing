import { describe, it, expect } from "vitest";
import {
  applyMeterOffsets,
  normalizeMeterInput,
  recordOffsetChange,
  describeOffsets,
  hasOffsets,
  MAX_OFFSET_KWH,
} from "@/lib/meter-offsets";
import type { Meter } from "@/lib/types";

const meter = (extra: Partial<Meter> = {}): Meter => ({
  id: "m1",
  serialNumber: "SN-1",
  name: "Main",
  meterIp: "10.0.0.1",
  meterPort: 502,
  meterUnitId: 1,
  ...extra,
});

const offsets = { tariff1OffsetKwh: 250, tariff2OffsetKwh: -100.5, tariff3OffsetKwh: 1.25, tariff4OffsetKwh: -2.5 };

describe("applyMeterOffsets", () => {
  it("adds each tariff's own offset and records it on the reading", () => {
    const result = applyMeterOffsets(
      { tariff1Kwh: 1000.25, tariff2Kwh: 500.5, tariff3Kwh: 60.75, tariff4Kwh: 35 },
      meter(offsets)
    );
    expect(result).toEqual({
      tariff1Kwh: 1250.25, tariff2Kwh: 400, tariff3Kwh: 62, tariff4Kwh: 32.5,
      ...offsets,
    });
  });

  it("leaves tariffs that weren't read untouched", () => {
    const result = applyMeterOffsets({ tariff1Kwh: 10 }, meter(offsets));
    expect(result).toEqual({ tariff1Kwh: 260, tariff1OffsetKwh: 250 });
  });

  it("rounds to 2 dp to avoid float noise", () => {
    expect(applyMeterOffsets({ tariff1Kwh: 0.1, tariff2Kwh: 0 }, meter({ tariff1OffsetKwh: 0.2 })).tariff1Kwh).toBe(0.3);
  });

  it("returns values unchanged without a meter or with zero offsets", () => {
    const values = { tariff1Kwh: 5, tariff2Kwh: 6 };
    expect(applyMeterOffsets(values, undefined)).toEqual(values);
    expect(applyMeterOffsets(values, meter({ tariff1OffsetKwh: 0 }))).toEqual(values);
  });

  it("drops offset fields a client sent in the values", () => {
    const result = applyMeterOffsets({ tariff1Kwh: 5, tariff2Kwh: 6, tariff1OffsetKwh: 99 }, undefined);
    expect(result).toEqual({ tariff1Kwh: 5, tariff2Kwh: 6 });
  });
});

describe("normalizeMeterInput", () => {
  it("accepts and rounds valid offsets, and strips client-sent history", () => {
    const body: Record<string, unknown> = { tariff1OffsetKwh: 250.126, tariff3OffsetKwh: null, meterT3Register: 346, offsetHistory: [] };
    expect(normalizeMeterInput(body)).toBeNull();
    expect(body).toEqual({ tariff1OffsetKwh: 250.13, tariff3OffsetKwh: null, meterT3Register: 346 });
  });

  it.each([
    [{ tariff2OffsetKwh: "12" }, "T2 offset must be a number"],
    [{ tariff1OffsetKwh: Number.NaN }, "T1 offset must be a number"],
    [{ tariff4OffsetKwh: -(MAX_OFFSET_KWH + 1) }, "T4 offset must be between"],
    [{ meterT3Register: 70000 }, "T3 register must be a whole number"],
    [{ meterT1Register: 1.5 }, "T1 register must be a whole number"],
    [{ registerUnit: "MWh" }, "Register unit must be Wh or kWh"],
    [{ hourRegister: 65536 }, "Hour register must be a whole number from 0 to 65535"],
    [{ nightRateStartHour: 24 }, "Night rate start hour must be a whole number from 0 to 23"],
    [{ nightRateEndMinute: 60 }, "Night rate end minute must be a whole number from 0 to 59"],
    [{ nightRateEndHourRegister: -1 }, "Night rate end hour register must be a whole number"],
  ])("rejects %o", (body, message) => {
    expect(normalizeMeterInput(body)).toContain(message);
  });
});

describe("recordOffsetChange", () => {
  it("appends an entry only when offsets change", () => {
    const before = meter({ tariff1OffsetKwh: 250 });
    expect(recordOffsetChange(before, { ...before, name: "Renamed" }).offsetHistory).toBeUndefined();

    const after = recordOffsetChange(before, { ...before, tariff1OffsetKwh: 0, tariff3OffsetKwh: -2.5 });
    expect(after.offsetHistory).toHaveLength(1);
    expect(after.offsetHistory![0]).toMatchObject({ from: { tariff1OffsetKwh: 250 }, to: { tariff3OffsetKwh: -2.5 } });
    expect(Date.parse(after.offsetHistory![0].changedAt)).not.toBeNaN();

    const again = recordOffsetChange(after, { ...after, tariff3OffsetKwh: 0 });
    expect(again.offsetHistory).toHaveLength(2);
  });

  it("records offsets set on a new meter", () => {
    expect(recordOffsetChange(undefined, meter({ tariff2OffsetKwh: 5 })).offsetHistory).toHaveLength(1);
    expect(recordOffsetChange(undefined, meter()).offsetHistory).toBeUndefined();
  });
});

describe("describeOffsets / hasOffsets", () => {
  it("summarises non-zero offsets", () => {
    expect(describeOffsets(offsets)).toBe("T1 +250.00, T2 −100.50, T3 +1.25, T4 −2.50");
    expect(describeOffsets({})).toBe("none");
    expect(hasOffsets(offsets)).toBe(true);
    expect(hasOffsets({ tariff1OffsetKwh: 0 })).toBe(false);
  });
});
