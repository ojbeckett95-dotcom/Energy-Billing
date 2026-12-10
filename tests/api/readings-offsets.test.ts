import { describe, it, expect, beforeEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { NextRequest } from "next/server";
import type { MeterReading } from "@/lib/types";

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "eb-readings-"));
process.env.DATA_DIR = DATA_DIR;

const { POST } = await import("@/app/api/readings/route");
const { readData, writeData } = await import("@/lib/db");

function seed() {
  const data = structuredClone(readData());
  data.customers = [{ id: "c1", name: "Acme", email: "a@example.com", address: "1 Road", accountNumber: "ACC-1", tariffPlanId: "t1", createdAt: "2025-01-01T00:00:00.000Z" }];
  data.meters = [{
    id: "m1", customerId: "c1", serialNumber: "SN-1", name: "Main", meterIp: "10.0.0.1", meterPort: 502, meterUnitId: 1,
    tariff1OffsetKwh: 250, tariff2OffsetKwh: -100.5, tariff3OffsetKwh: 1.25, tariff4OffsetKwh: -2.5,
  }];
  data.meterReadings = [];
  writeData(data);
}

async function post(body: Record<string, unknown>) {
  const res = await POST(new NextRequest("http://localhost/api/readings", { method: "POST", body: JSON.stringify(body) }));
  return { status: res.status, reading: (await res.json()) as MeterReading };
}

const base = { meterId: "m1", readingDate: "2025-03-01T00:00:00.000Z", readMethod: "manual" };

beforeEach(() => {
  fs.rmSync(path.join(DATA_DIR, "app-data.json"), { force: true });
  seed();
});

describe("POST /api/readings dates", () => {
  it("stores the form's date as server time", async () => {
    const { status, reading } = await post({ ...base, readingDate: "2026-07-01T00:30", tariff1Kwh: 1, applyMeterOffset: false });
    expect(status).toBe(201);
    expect(reading.readingDate.substring(0, 16)).toBe("2026-07-01T00:30");
    expect(Date.parse(reading.readingDate)).toBe(new Date(2026, 6, 1, 0, 30).getTime());
  });
});

describe("POST /api/readings with meter offsets", () => {
  it("applies every tariff's offset by default", async () => {
    const { status, reading } = await post({ ...base, tariff1Kwh: 900, tariff2Kwh: 450, tariff3Kwh: 45, tariff4Kwh: 30 });
    expect(status).toBe(201);
    expect(reading).toMatchObject({
      customerId: "c1",
      tariff1Kwh: 1150, tariff2Kwh: 349.5, tariff3Kwh: 46.25, tariff4Kwh: 27.5,
      tariff1OffsetKwh: 250, tariff2OffsetKwh: -100.5, tariff3OffsetKwh: 1.25, tariff4OffsetKwh: -2.5,
    });
    expect(readData().meterReadings).toHaveLength(1);
  });

  it("saves values as entered when applyMeterOffset is false", async () => {
    const { reading } = await post({ ...base, tariff1Kwh: 77, tariff2Kwh: 177, applyMeterOffset: false });
    expect(reading.tariff1Kwh).toBe(77);
    expect(reading.tariff2Kwh).toBe(177);
    expect(reading.tariff1OffsetKwh).toBeUndefined();
  });

  it("stores a blank tariff 2 as 0 without applying its offset", async () => {
    const { reading } = await post({ ...base, tariff1Kwh: 10 });
    expect(reading.tariff2Kwh).toBe(0);
    expect(reading.tariff2OffsetKwh).toBeUndefined();
    expect(reading.tariff3Kwh).toBeUndefined();
  });
});
