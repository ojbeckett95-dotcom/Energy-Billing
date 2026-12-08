import { describe, it, expect } from "vitest";
import type { MeterReading, MeterReadingFailure } from "@/lib/types";
import {
  addAutoReading,
  checkReadingSanity,
  latestReadingForMeter,
  mapWithConcurrency,
  mergeMeterFailures,
} from "@/lib/readings";

function reading(id: string, readingDate: string, t1: number, t2: number, extra: Partial<MeterReading> = {}): MeterReading {
  return { id, customerId: "c1", meterId: "m1", readingDate, tariff1Kwh: t1, tariff2Kwh: t2, readMethod: "modbus", ...extra };
}

describe("latestReadingForMeter", () => {
  it("picks the newest reading of that meter regardless of order", () => {
    const rs = [
      reading("a", "2026-12-07T10:00:00.000Z", 1, 1),
      reading("b", "2026-12-07T12:00:00.000Z", 2, 2),
      reading("c", "2026-12-07T11:00:00.000Z", 3, 3),
      reading("d", "2026-12-07T13:00:00.000Z", 4, 4, { meterId: "m2" }),
    ];
    expect(latestReadingForMeter(rs, "m1")?.id).toBe("b");
    expect(latestReadingForMeter(rs, "m3")).toBeUndefined();
  });

  it("compares dates as instants, not strings", () => {
    const rs = [
      reading("sched", "2026-12-07T12:00:00.000Z", 1, 1),
      reading("manual", "2026-12-07T06:00:00-08:00", 2, 2, { readMethod: "manual" }),
    ];
    expect(latestReadingForMeter(rs, "m1")?.id).toBe("manual");
  });
});

describe("addAutoReading", () => {
  const first = reading("first", "2026-12-07T09:00:00.000Z", 100, 50);
  const prev = reading("old", "2026-12-07T10:00:00.000Z", 100, 50);

  it("replaces the latest reading when the values are unchanged", () => {
    const next = reading("new", "2026-12-07T10:01:00.000Z", 100, 50);
    const { readings, replaced } = addAutoReading([first, prev], next);
    expect(replaced).toBe(true);
    expect(readings).toEqual([first, next]);
  });

  it("treats a missing T3/T4 as 0", () => {
    const next = reading("new", "2026-12-07T10:01:00.000Z", 100, 50, { tariff3Kwh: 0 });
    expect(addAutoReading([first, prev], next).replaced).toBe(true);
    const changed = reading("new", "2026-12-07T10:01:00.000Z", 100, 50, { tariff3Kwh: 1 });
    expect(addAutoReading([first, prev], changed).replaced).toBe(false);
  });

  it("never replaces a bill's opening or closing reading", () => {
    const next = reading("new", "2026-12-07T10:01:00.000Z", 100, 50);
    const { readings, replaced } = addAutoReading([first, prev], next, new Set(["old"]));
    expect(replaced).toBe(false);
    expect(readings.map((r) => r.id)).toEqual(["first", "old", "new"]);
  });

  it("appends when any value changed", () => {
    const next = reading("new", "2026-12-07T10:01:00.000Z", 100.01, 50);
    const { readings, replaced } = addAutoReading([first, prev], next);
    expect(replaced).toBe(false);
    expect(readings.map((r) => r.id)).toEqual(["first", "old", "new"]);
  });

  it.each([
    ["manual", { readMethod: "manual" as const }],
    ["billed", { billedInBillId: "bill-1" }],
    ["archived", { archived: true }],
    ["noted", { notes: "Pulled and checked on site" }],
  ])("never replaces a %s reading", (_label, extra) => {
    const kept = reading("old", "2026-12-07T10:00:00.000Z", 100, 50, extra);
    const next = reading("new", "2026-12-07T10:01:00.000Z", 100, 50);
    expect(addAutoReading([first, kept], next).readings.map((r) => r.id)).toEqual(["first", "old", "new"]);
  });

  it("only compares with the same meter's latest reading", () => {
    const other = reading("other", "2026-12-07T10:00:30.000Z", 100, 50, { meterId: "m2" });
    const next = reading("new", "2026-12-07T10:01:00.000Z", 100, 50);
    const { readings } = addAutoReading([first, prev, other], next);
    expect(readings.map((r) => r.id)).toEqual(["first", "other", "new"]);
  });

  it("keeps the meter's first reading, where the first bill starts", () => {
    const next = reading("new", "2026-12-07T10:01:00.000Z", 100, 50);
    const { readings, replaced } = addAutoReading([prev], next);
    expect(replaced).toBe(false);
    expect(readings.map((r) => r.id)).toEqual(["old", "new"]);
    expect(addAutoReading(readings, reading("newer", "2026-12-07T10:02:00.000Z", 100, 50)).readings.map((r) => r.id)).toEqual(["old", "newer"]);
  });

  it("does not replace a reading dated after the new one", () => {
    const future = reading("future", "2026-12-08T00:00:00.000Z", 100, 50);
    const next = reading("new", "2026-12-07T10:01:00.000Z", 100, 50);
    expect(addAutoReading([first, future], next).replaced).toBe(false);
  });
});

describe("checkReadingSanity", () => {
  const prev = reading("old", "2026-12-07T10:00:00.000Z", 1234.57, 2345.68);

  it("accepts the first reading and normal increases", () => {
    expect(checkReadingSanity(undefined, reading("n", "x", 1234567, 0))).toBeNull();
    expect(checkReadingSanity(prev, reading("n", "x", 1240, 2400))).toBeNull();
    expect(checkReadingSanity(prev, reading("n", "x", 1234.57, 2345.68))).toBeNull();
  });

  it("flags values that are not numbers, even on a first reading", () => {
    expect(checkReadingSanity(undefined, reading("n", "2026-12-07T10:00:00.000Z", NaN, 50))).toMatch(/T1 is not a number/);
  });

  it("flags a register that went down", () => {
    expect(checkReadingSanity(prev, reading("n", "x", 1200, 2345.68))).toBe("T1 went down from 1234.57 to 1200 kWh");
  });

  it("ignores float rounding noise", () => {
    expect(checkReadingSanity(prev, reading("n", "x", 1234.565, 2345.68))).toBeNull();
  });

  it("flags a 1000x unit error", () => {
    expect(checkReadingSanity(prev, reading("n", "x", 1234577, 2345678)))
      .toBe("T1 jumped from 1234.57 to 1234577 kWh; T2 jumped from 2345.68 to 2345678 kWh");
  });

  it("does not flag big ratios on small meters", () => {
    const young = reading("old", "x", 5, 1);
    expect(checkReadingSanity(young, reading("n", "x", 200, 30))).toBeNull();
  });

  it("checks T3/T4 only when both readings have them", () => {
    const withT3 = reading("old", "x", 10, 10, { tariff3Kwh: 500 });
    expect(checkReadingSanity(withT3, reading("n", "x", 10, 10))).toBeNull();
    expect(checkReadingSanity(withT3, reading("n", "x", 10, 10, { tariff3Kwh: 400 }))).toBe("T3 went down from 500 to 400 kWh");
  });
});

describe("mergeMeterFailures", () => {
  const f = (meterId: string, error = "timeout") => ({ meterId, meterName: `Meter ${meterId}`, error });

  it("keeps one entry per meter with a running count", () => {
    let list: MeterReadingFailure[] = [];
    list = mergeMeterFailures(list, [f("m1"), f("m2")], [], "2026-12-07T10:00:00.000Z");
    list = mergeMeterFailures(list, [f("m1", "refused")], ["m2"], "2026-12-07T10:01:00.000Z");
    list = mergeMeterFailures(list, [f("m1", "refused")], [], "2026-12-07T10:02:00.000Z");
    expect(list).toEqual([{
      meterId: "m1",
      meterName: "Meter m1",
      error: "refused",
      timestamp: "2026-12-07T10:02:00.000Z",
      count: 3,
      firstFailedAt: "2026-12-07T10:00:00.000Z",
    }]);
  });

  it("drops a meter once it reads successfully, restarting the count later", () => {
    let list = mergeMeterFailures([], [f("m1")], [], "2026-12-07T10:00:00.000Z");
    list = mergeMeterFailures(list, [], ["m1"], "2026-12-07T10:01:00.000Z");
    expect(list).toEqual([]);
    list = mergeMeterFailures(list, [f("m1")], [], "2026-12-07T10:02:00.000Z");
    expect(list[0]).toMatchObject({ count: 1, firstFailedAt: "2026-12-07T10:02:00.000Z" });
  });

  it("folds the old one-row-per-failure log into one entry per meter", () => {
    const legacy: MeterReadingFailure[] = [
      { ...f("m1"), timestamp: "2026-12-07T10:00:00.000Z" },
      { ...f("m2"), timestamp: "2026-12-07T10:00:00.000Z" },
      { ...f("m1", "refused"), timestamp: "2026-12-07T10:01:00.000Z" },
    ];
    const list = mergeMeterFailures(legacy, [], [], "");
    expect(list).toEqual([
      { ...f("m2"), timestamp: "2026-12-07T10:00:00.000Z", count: 1, firstFailedAt: "2026-12-07T10:00:00.000Z" },
      { ...f("m1", "refused"), timestamp: "2026-12-07T10:01:00.000Z", count: 2, firstFailedAt: "2026-12-07T10:00:00.000Z" },
    ]);
  });
});

describe("mapWithConcurrency", () => {
  it("runs calls in parallel up to the limit and keeps result order", async () => {
    let running = 0;
    let peak = 0;
    const results = await mapWithConcurrency([30, 10, 20, 5, 15], 3, async (ms) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, ms));
      running--;
      return ms * 2;
    });
    expect(results).toEqual([60, 20, 40, 10, 30]);
    expect(peak).toBe(3);
  });

  it("handles an empty list", async () => {
    expect(await mapWithConcurrency([], 5, async () => 1)).toEqual([]);
  });
});
