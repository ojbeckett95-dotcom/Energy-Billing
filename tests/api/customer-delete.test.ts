import { describe, it, expect, beforeEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { NextRequest } from "next/server";

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "eb-customer-delete-"));
process.env.DATA_DIR = DATA_DIR;

const { DELETE } = await import("@/app/api/customers/[id]/route");
const { readData, writeData } = await import("@/lib/db");

const del = (id: string) => DELETE(new NextRequest(`http://localhost/api/customers/${id}`, { method: "DELETE" }), { params: Promise.resolve({ id }) });

beforeEach(() => {
  fs.rmSync(path.join(DATA_DIR, "app-data.json"), { force: true });
  const data = structuredClone(readData());
  data.customers = ["c1", "c2"].map(id => ({ id, name: id, email: `${id}@example.com`, address: "1 Road", accountNumber: id, tariffPlanId: "t1", createdAt: "2025-01-01T00:00:00.000Z" }));
  data.meters = [{ id: "m1", customerId: "c1", serialNumber: "SN-1", name: "Main", meterIp: "10.0.0.1", meterPort: 502, meterUnitId: 1 }];
  data.customerTariffSchedules = [{ id: "s2", customerId: "c2", tariffRateId: "t1", effectiveFrom: "2025-06-01" }];
  writeData(data);
});

describe("DELETE /api/customers/[id]", () => {
  it("refuses while a meter is assigned, leaving the customer's data in place", async () => {
    const res = await del("c1");
    expect(res.status).toBe(409);
    expect(readData().customers.map(c => c.id)).toContain("c1");
  });

  it("deletes a customer with no meters or bills, along with their tariff schedules", async () => {
    const res = await del("c2");
    expect(res.status).toBe(200);
    expect(readData().customers.map(c => c.id)).toEqual(["c1"]);
    expect(readData().customerTariffSchedules).toEqual([]);
  });
});
