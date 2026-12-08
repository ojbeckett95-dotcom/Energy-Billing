import { describe, it, expect, beforeEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { NextRequest } from "next/server";
import type { Bill, MeterReading } from "@/lib/types";

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "eb-bill-routes-"));
process.env.DATA_DIR = DATA_DIR;

const pdf = vi.hoisted(() => ({ onGenerate: () => {} }));
vi.mock("@/lib/pdf-generator", () => ({
  generateBillPDF: vi.fn(async () => {
    pdf.onGenerate();
    return new Uint8Array([37, 80, 68, 70]);
  }),
}));

const billRoute = await import("@/app/api/bills/[id]/route");
const readingRoute = await import("@/app/api/readings/[id]/route");
const { readData, writeData, updateData } = await import("@/lib/db");

function reading(id: string, date: string, t1: number, extra: Partial<MeterReading> = {}): MeterReading {
  return { id, customerId: "c1", meterId: "m1", readingDate: date, tariff1Kwh: t1, tariff2Kwh: 0, readMethod: "modbus", ...extra };
}

function bill(id: string, opening: string, closing: string): Bill {
  return {
    id, customerId: "c1", meterId: "m1", tariffRateId: "t1",
    billingPeriodStart: "2025-02-01", billingPeriodEnd: "2025-03-01",
    openingReadingId: opening, closingReadingId: closing,
    tariff1Usage: 0, tariff2Usage: 0, tariff1Cost: 0, tariff2Cost: 0,
    standingCharge: 0, subtotal: 0, vat: 0, total: 0, status: "draft", generatedAt: "2025-03-01T00:00:00.000Z",
  };
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  fs.rmSync(path.join(DATA_DIR, "app-data.json"), { force: true });
  const data = structuredClone(readData());
  data.customers = [{ id: "c1", name: "Acme", email: "a@example.com", address: "1 Road", accountNumber: "ACC-1", tariffPlanId: "t1", createdAt: "2025-01-01T00:00:00.000Z" }];
  data.meters = [{ id: "m1", customerId: "c1", serialNumber: "SN-1", name: "Main", meterIp: "10.0.0.1", meterPort: 502, meterUnitId: 1 }];
  data.tariffRates = [{ id: "t1", name: "Std", effectiveFrom: "2025-01-01", tariff1RatePerKwh: 0.3, tariff2Enabled: true, tariff2RatePerKwh: 0.1, tariff1Label: "Day", tariff2Label: "Night", standingChargePerDay: 0.5, vatRate: 5 }];
  data.meterReadings = [
    reading("r1", "2025-02-01T00:00:00.000Z", 100, { billedInBillId: "b1" }),
    reading("r2", "2025-02-15T00:00:00.000Z", 150, { billedInBillId: "b2" }),
    reading("r3", "2025-03-01T00:00:00.000Z", 200, { billedInBillId: "b2" }),
  ];
  data.bills = [bill("b1", "r1", "r2"), bill("b2", "r2", "r3")];
  writeData(data);
});

describe("DELETE /api/bills/[id]", () => {
  it("relinks the previous bill's closing reading instead of unbilling it", async () => {
    await billRoute.DELETE(new NextRequest("http://localhost/api/bills/b2", { method: "DELETE" }), params("b2"));
    const after = readData();
    expect(after.bills.map((b) => b.id)).toEqual(["b1"]);
    expect(after.meterReadings.find((r) => r.id === "r2")?.billedInBillId).toBe("b1");
    expect(after.meterReadings.find((r) => r.id === "r3")?.billedInBillId).toBeUndefined();

    const res = await readingRoute.DELETE(new NextRequest("http://localhost/api/readings/r2", { method: "DELETE" }), params("r2"));
    expect(res.status).toBe(409);
  });
});

describe("PATCH /api/bills/[id]", () => {
  it("keeps readings saved while the PDF was being regenerated", async () => {
    pdf.onGenerate = () => updateData((d) => { d.meterReadings.push(reading("r4", "2025-03-02T00:00:00.000Z", 210)); });
    const res = await billRoute.PATCH(
      new NextRequest("http://localhost/api/bills/b2", { method: "PATCH", body: JSON.stringify({ action: "regenerate-pdf" }) }),
      params("b2"),
    );
    pdf.onGenerate = () => {};
    expect(res.status).toBe(200);
    const after = readData();
    expect(after.meterReadings.map((r) => r.id)).toContain("r4");
    expect(after.bills.find((b) => b.id === "b2")?.pdfBase64).toBeTruthy();
  });
});

describe("PATCH /api/readings/[id]", () => {
  it("stores an edited date as UTC ISO", async () => {
    const res = await readingRoute.PATCH(
      new NextRequest("http://localhost/api/readings/r9", { method: "PATCH", body: JSON.stringify({ readingDate: "2026-07-01T10:30:00+01:00" }) }),
      params("r9"),
    );
    expect(res.status).toBe(404);
    updateData((d) => { d.meterReadings.push(reading("r9", "2025-03-05T00:00:00.000Z", 220)); });
    const ok = await readingRoute.PATCH(
      new NextRequest("http://localhost/api/readings/r9", { method: "PATCH", body: JSON.stringify({ readingDate: "2026-07-01T10:30:00+01:00" }) }),
      params("r9"),
    );
    expect(((await ok.json()) as MeterReading).readingDate).toBe("2026-07-01T09:30:00.000Z");
  });

  it("rejects an invalid date", async () => {
    const res = await readingRoute.PATCH(
      new NextRequest("http://localhost/api/readings/r3", { method: "PATCH", body: JSON.stringify({ readingDate: "nope" }) }),
      params("r3"),
    );
    expect(res.status).toBe(400);
  });
});
