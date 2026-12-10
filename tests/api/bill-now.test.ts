import { describe, it, expect, beforeEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { NextRequest } from "next/server";
import type { Bill, MeterReading } from "@/lib/types";

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "eb-bill-now-"));
process.env.DATA_DIR = DATA_DIR;

vi.mock("@/lib/pdf-generator", () => ({
  generateBillPDF: vi.fn(async () => new Uint8Array([37, 80, 68, 70])),
}));

const { POST } = await import("@/app/api/customers/[id]/bill-now/route");
const { readData, writeData } = await import("@/lib/db");

function reading(id: string, date: string, t1: number): MeterReading {
  return { id, customerId: "c1", meterId: "m1", readingDate: date, tariff1Kwh: t1, tariff2Kwh: 0, readMethod: "modbus" };
}

function bill(id: string, start: string, end: string, opening: string, closing: string, standingCharge: number): Bill {
  return {
    id, customerId: "c1", meterId: "m1", tariffRateId: "t1",
    billingPeriodStart: start, billingPeriodEnd: end,
    openingReadingId: opening, closingReadingId: closing,
    tariff1Usage: 0, tariff2Usage: 0, tariff1Cost: 0, tariff2Cost: 0,
    standingCharge, subtotal: standingCharge, vat: 0, total: standingCharge,
    status: "draft", generatedAt: "2025-03-01T00:00:00.000Z",
  };
}

function seed(readings: MeterReading[], bills: Bill[]) {
  fs.rmSync(path.join(DATA_DIR, "app-data.json"), { force: true });
  const data = structuredClone(readData());
  data.customers = [{ id: "c1", name: "Acme", email: "a@example.com", address: "1 Road", accountNumber: "ACC-1", tariffPlanId: "t1", createdAt: "2025-01-01T00:00:00.000Z" }];
  data.meters = [{ id: "m1", customerId: "c1", serialNumber: "SN-1", name: "Main", meterIp: "10.0.0.1", meterPort: 502, meterUnitId: 1 }];
  data.tariffRates = [{ id: "t1", name: "Std", effectiveFrom: "2025-01-01", tariff1RatePerKwh: 1, tariff2Enabled: true, tariff2RatePerKwh: 0.1, tariff1Label: "Day", tariff2Label: "Night", standingChargePerDay: 0.5, vatRate: 0 }];
  data.meterReadings = readings;
  data.bills = bills;
  writeData(data);
}

async function billNow(): Promise<Bill> {
  const res = await POST(new NextRequest("http://localhost/api/customers/c1/bill-now", { method: "POST" }), { params: Promise.resolve({ id: "c1" }) });
  const { results } = await res.json() as { results: { billId?: string; error?: string }[] };
  expect(results[0].error).toBeUndefined();
  return readData().bills.find(b => b.id === results[0].billId)!;
}

beforeEach(() => fs.rmSync(path.join(DATA_DIR, "app-data.json"), { force: true }));

describe("POST /api/customers/[id]/bill-now", () => {
  it("starts after a standing-charge-only bill instead of charging its days again", async () => {
    seed(
      [reading("r1", "2025-01-01T12:00:00.000Z", 100), reading("r2", "2025-02-15T12:00:00.000Z", 130)],
      [
        bill("b1", "2024-12-01", "2025-01-01", "r0", "r1", 15.5),
        bill("b2", "2025-01-01", "2025-02-01", "r1", "r1", 15.5),
      ],
    );
    const next = await billNow();
    expect(next.openingReadingId).toBe("r1");
    expect(next.tariff1Usage).toBe(30);
    expect(next.standingCharge).toBeCloseTo(14 * 0.5);
  });

  it("bills earlier usage at its own tariff after a standing-charge-only bill", async () => {
    seed(
      [
        reading("r1", "2025-01-01T12:00:00.000Z", 100),
        reading("r2", "2025-01-10T12:00:00.000Z", 110),
        reading("r3", "2025-02-15T12:00:00.000Z", 130),
      ],
      [
        bill("b1", "2024-12-01", "2025-01-01", "r0", "r1", 15.5),
        bill("b2", "2025-01-01", "2025-02-01", "r1", "r1", 15.5),
      ],
    );
    const data = structuredClone(readData());
    data.tariffRates.push({ ...data.tariffRates[0], id: "t2", name: "New", tariff1RatePerKwh: 2 });
    data.customerTariffSchedules = [{ id: "s1", customerId: "c1", tariffRateId: "t2", effectiveFrom: "2025-01-05" }];
    writeData(data);
    const next = await billNow();
    expect(next.tariff1Usage).toBe(30);
    expect(next.tariff1Cost).toBeCloseTo(10 * 1 + 20 * 2);
    expect(next.standingCharge).toBeCloseTo(14 * 0.5);
  });

  it("bills a backfilled reading dated before the last standing-charge-only bill ended", async () => {
    seed(
      [reading("r1", "2025-01-01T12:00:00.000Z", 100), reading("r2", "2025-01-20T12:00:00.000Z", 125)],
      [
        bill("b1", "2024-12-01", "2025-01-01", "r0", "r1", 15.5),
        bill("b2", "2025-01-01", "2025-02-01", "r1", "r1", 15.5),
      ],
    );
    const next = await billNow();
    expect(next.openingReadingId).toBe("r1");
    expect(next.tariff1Usage).toBe(25);
    expect(next.standingCharge).toBe(0);

    const data = structuredClone(readData());
    data.meterReadings.push(reading("r3", "2025-02-15T12:00:00.000Z", 140));
    writeData(data);
    const after = await billNow();
    expect(after.openingReadingId).toBe("r2");
    expect(after.tariff1Usage).toBe(15);
    expect(after.standingCharge).toBeCloseTo(14 * 0.5);
  });

  it("opens at the later of two bills ending on the same day", async () => {
    seed(
      [
        reading("r1", "2025-01-01T12:00:00.000Z", 100),
        reading("r2", "2025-02-01T08:00:00.000Z", 150),
        reading("r3", "2025-02-01T18:00:00.000Z", 160),
        reading("r4", "2025-02-11T12:00:00.000Z", 200),
      ],
      [
        bill("b1", "2025-01-01", "2025-02-01", "r1", "r2", 15.5),
        bill("b2", "2025-02-01", "2025-02-01", "r2", "r3", 0.5),
      ],
    );
    const next = await billNow();
    expect(next.openingReadingId).toBe("r3");
    expect(next.tariff1Usage).toBe(40);
    expect(next.standingCharge).toBeCloseTo(9 * 0.5);
  });
});
