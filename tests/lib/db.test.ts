import { describe, it, expect, beforeEach, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import type { AppData, MeterReading } from "@/lib/types";

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "eb-db-"));
process.env.DATA_DIR = DATA_DIR;

const {
  readData,
  writeData,
  generateId,
  generateBillId,
  saveBillPDFToFile,
  archiveOldReadings,
  getActiveTariffId,
  backupDataFile,
  listBackups,
  exportData,
  importData,
  BACKUP_DIR,
  DAILY_BACKUPS_KEPT,
} = await import("@/lib/db");

const DATA_FILE = path.join(DATA_DIR, "app-data.json");
const ARCHIVE_FILE = path.join(DATA_DIR, "readings-archive.json");

function reading(id: string, readingDate: string): MeterReading {
  return {
    id,
    customerId: "c1",
    meterId: "m1",
    readingDate,
    tariff1Kwh: 10,
    tariff2Kwh: 5,
    readMethod: "manual",
  };
}

function isoMonthsAgo(months: number): string {
  const d = new Date();
  d.setMonth(d.getMonth() - months);
  return d.toISOString();
}

beforeEach(() => {
  fs.rmSync(DATA_FILE, { force: true });
  fs.rmSync(ARCHIVE_FILE, { force: true });
});

afterAll(() => {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

describe("readData / writeData", () => {
  it("creates the data file with defaults when missing", () => {
    const data = readData();
    expect(fs.existsSync(DATA_FILE)).toBe(true);
    expect(data.customers).toEqual([]);
    expect(data.branding.companyName).toBe("Your Energy Company");
    expect(data.schedulerSettings.serverPort).toBe(3001);
    expect(data.authSettings.sessionSecret).toMatch(/^[0-9a-f]{64}$/);
  });

  it("round-trips written data", () => {
    // cloned: readData() returns the shared defaults object when no file exists yet
    const data = structuredClone(readData());
    data.customers.push({
      id: "c1",
      name: "Acme",
      email: "a@example.com",
      address: "1 Road",
      accountNumber: "ACC-1",
      tariffPlanId: "t1",
      createdAt: "2025-01-01T00:00:00.000Z",
    });
    writeData(data);
    expect(readData().customers).toHaveLength(1);
    expect(readData().customers[0].name).toBe("Acme");
  });

  it("converts saved reading dates to server time", () => {
    const data = readData();
    data.meterReadings = [reading("utc", "2026-06-30T23:30:00.000Z"), reading("local", "2026-07-01T00:30")];
    fs.writeFileSync(DATA_FILE, JSON.stringify(data));
    const [utc, local] = readData().meterReadings;
    expect(Date.parse(utc.readingDate)).toBe(Date.parse("2026-06-30T23:30:00.000Z"));
    expect(utc.readingDate).toMatch(/[+-]\d{2}:\d{2}$/);
    expect(local.readingDate.substring(0, 16)).toBe("2026-07-01T00:30");
    expect(Date.parse(local.readingDate)).toBe(new Date(2026, 6, 1, 0, 30).getTime());
  });

  it("merges partial settings with defaults and fills missing collections", () => {
    fs.writeFileSync(
      DATA_FILE,
      JSON.stringify({ branding: { companyName: "Custom Co" }, emailSettings: { smtpHost: "smtp.test" } }),
      "utf-8"
    );
    const data = readData();
    expect(data.branding.companyName).toBe("Custom Co");
    expect(data.branding.paymentTermsDays).toBe(14);
    expect(data.emailSettings.smtpHost).toBe("smtp.test");
    expect(data.emailSettings.smtpPort).toBe(587);
    expect(data.meters).toEqual([]);
    expect(data.bills).toEqual([]);
  });

  it("moves a corrupt data file aside and throws instead of using defaults", async () => {
    const { DataCorruptError } = await import("@/lib/db");
    fs.writeFileSync(DATA_FILE, "{ not json", "utf-8");
    expect(() => readData()).toThrow(DataCorruptError);
    expect(fs.existsSync(DATA_FILE)).toBe(false);
    const dir = path.dirname(DATA_FILE);
    expect(fs.readdirSync(dir).some(f => f.startsWith(path.basename(DATA_FILE) + ".corrupt-"))).toBe(true);
  });
});

describe("generateId", () => {
  it("returns unique lowercase alphanumeric ids", () => {
    const ids = new Set(Array.from({ length: 200 }, generateId));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(/^[0-9a-z]+$/);
  });
});

describe("generateBillId", () => {
  const date = new Date(2025, 2, 7); // 07/03/2025

  it("formats account, last 5 serial chars and DDMMYYYY", () => {
    expect(generateBillId("ACC-001", "SN-123456789", date)).toBe("ACC001-56789-07032025");
  });

  it("strips non-alphanumeric characters and uppercases", () => {
    expect(generateBillId("acc/1 2", "ab-cd", date)).toBe("ACC12-ABCD-07032025");
  });

  it("uses placeholders when account or serial contain no usable characters", () => {
    expect(generateBillId("", undefined, date)).toBe("ACCT-XXXXX-07032025");
    expect(generateBillId("!!!", "###", date)).toBe("ACCT-XXXXX-07032025");
  });

  it("zero-pads single digit days and months", () => {
    expect(generateBillId("A", "B", new Date(2025, 0, 1))).toBe("A-B-01012025");
  });
});

describe("saveBillPDFToFile", () => {
  it("writes the PDF into an absolute storage directory", () => {
    const dir = path.join(DATA_DIR, "pdfs");
    const filePath = saveBillPDFToFile("BILL-1", new Uint8Array([1, 2, 3]), dir);
    expect(filePath).toBe(path.join(dir, "BILL-1.pdf"));
    expect(Array.from(fs.readFileSync(filePath))).toEqual([1, 2, 3]);
  });

  it("resolves relative storage paths against the working directory", () => {
    const rel = path.relative(process.cwd(), path.join(DATA_DIR, "rel-pdfs"));
    const filePath = saveBillPDFToFile("BILL-2", new Uint8Array([9]), rel);
    expect(filePath).toBe(path.join(process.cwd(), rel, "BILL-2.pdf"));
    expect(fs.existsSync(filePath)).toBe(true);
  });
});

describe("archiveOldReadings", () => {
  function bill(id: string, opening: string, closing: string) {
    return {
      id, customerId: "c1", meterId: "m1", tariffRateId: "t1", billingPeriodStart: "2025-01-01", billingPeriodEnd: "2025-02-01",
      openingReadingId: opening, closingReadingId: closing, tariff1Usage: 0, tariff2Usage: 0, tariff1Cost: 0, tariff2Cost: 0,
      standingCharge: 0, subtotal: 0, vat: 0, total: 0, status: "draft" as const, generatedAt: "2025-02-01T00:00:00.000Z",
    };
  }

  /** Seeds readings, billed up to `closingId` when given. */
  function seedReadings(readings: MeterReading[], closingId?: string): AppData {
    const data = structuredClone(readData());
    data.meterReadings = readings;
    data.bills = closingId ? [bill("b1", readings[0].id, closingId)] : [];
    writeData(data);
    return data;
  }

  it("is a no-op when months is zero or negative", () => {
    seedReadings([reading("r1", isoMonthsAgo(24)), reading("r2", isoMonthsAgo(12))], "r2");
    expect(archiveOldReadings(0)).toEqual({ archived: 0, archiveFile: "" });
    expect(archiveOldReadings(-1)).toEqual({ archived: 0, archiveFile: "" });
    expect(readData().meterReadings).toHaveLength(2);
  });

  it("moves billed readings older than the cutoff out of the data file", () => {
    seedReadings([reading("old", isoMonthsAgo(6)), reading("recent", isoMonthsAgo(1))], "recent");
    const result = archiveOldReadings(3);
    expect(result.archived).toBe(1);
    expect(result.archiveFile).toBe(ARCHIVE_FILE);
    expect(readData().meterReadings.map(r => r.id)).toEqual(["recent"]);
    expect(JSON.parse(fs.readFileSync(ARCHIVE_FILE, "utf-8")).map((r: MeterReading) => r.id)).toEqual(["old"]);
  });

  it("appends to an existing archive and skips ids already archived", () => {
    fs.writeFileSync(ARCHIVE_FILE, JSON.stringify([reading("old", isoMonthsAgo(6))]), "utf-8");
    seedReadings([reading("old", isoMonthsAgo(6)), reading("older", isoMonthsAgo(9)), reading("recent", isoMonthsAgo(1))], "recent");
    const result = archiveOldReadings(3);
    expect(result.archived).toBe(1);
    const archived = JSON.parse(fs.readFileSync(ARCHIVE_FILE, "utf-8")) as MeterReading[];
    expect(archived.map(r => r.id)).toEqual(["old", "older"]);
    expect(readData().meterReadings.map(r => r.id)).toEqual(["recent"]);
  });

  it("reports nothing archived when all readings are inside the retention window", () => {
    seedReadings([reading("recent", isoMonthsAgo(1))]);
    expect(archiveOldReadings(3)).toEqual({ archived: 0, archiveFile: ARCHIVE_FILE });
    expect(readData().meterReadings).toHaveLength(1);
  });

  it("keeps the latest bill's closing reading, which opens the next bill", () => {
    seedReadings([reading("r1", isoMonthsAgo(9)), reading("r2", isoMonthsAgo(6)), reading("r3", isoMonthsAgo(1))], "r2");
    expect(archiveOldReadings(3).archived).toBe(1);
    expect(readData().meterReadings.map(r => r.id)).toEqual(["r2", "r3"]);
  });

  it("keeps old readings that are not billed yet", () => {
    seedReadings([reading("r1", isoMonthsAgo(9)), reading("r2", isoMonthsAgo(6)), reading("r3", isoMonthsAgo(5))], "r1");
    expect(archiveOldReadings(3).archived).toBe(0);
    expect(readData().meterReadings.map(r => r.id)).toEqual(["r1", "r2", "r3"]);
  });

  it("keeps a former customer's closing reading after the meter is reassigned and billed", () => {
    const data = seedReadings([reading("r1", isoMonthsAgo(12)), reading("r2", isoMonthsAgo(9))], "r2");
    data.meterReadings.push({ ...reading("r3", isoMonthsAgo(8)), customerId: "c2" }, { ...reading("r4", isoMonthsAgo(6)), customerId: "c2" });
    data.bills.push({ ...bill("b2", "r3", "r4"), customerId: "c2" });
    writeData(data);
    expect(archiveOldReadings(3).archived).toBe(2);
    expect(readData().meterReadings.map(r => r.id)).toEqual(["r2", "r4"]);
  });

  it("recovers from a corrupt archive file by rewriting it", () => {
    fs.writeFileSync(ARCHIVE_FILE, "not json", "utf-8");
    seedReadings([reading("old", isoMonthsAgo(6)), reading("recent", isoMonthsAgo(1))], "recent");
    expect(archiveOldReadings(3).archived).toBe(1);
    expect(JSON.parse(fs.readFileSync(ARCHIVE_FILE, "utf-8"))).toHaveLength(1);
  });
});

describe("getActiveTariffId", () => {
  const data = {
    customers: [
      { id: "c1", tariffPlanId: "plan-a" },
      { id: "c2", tariffPlanId: "plan-b" },
      { id: "c3" },
    ],
    customerTariffSchedules: [
      { id: "s1", customerId: "c1", tariffRateId: "sched-old", effectiveFrom: "2025-01-01" },
      { id: "s2", customerId: "c1", tariffRateId: "sched-new", effectiveFrom: "2025-06-01" },
      { id: "s3", customerId: "c2", tariffRateId: "other", effectiveFrom: "2025-01-01" },
    ],
  } as unknown as AppData;

  it("picks the latest schedule effective on or before the date", () => {
    expect(getActiveTariffId("c1", "2025-06-01", data)).toBe("sched-new");
    expect(getActiveTariffId("c1", "2025-12-31", data)).toBe("sched-new");
    expect(getActiveTariffId("c1", "2025-03-15", data)).toBe("sched-old");
  });

  it("falls back to the customer's tariff plan when no schedule applies yet", () => {
    expect(getActiveTariffId("c1", "2024-12-31", data)).toBe("plan-a");
  });

  it("ignores schedules belonging to other customers", () => {
    expect(getActiveTariffId("c2", "2024-01-01", data)).toBe("plan-b");
  });

  it("returns an empty string for unknown customers or missing tariff plans", () => {
    expect(getActiveTariffId("nope", "2025-06-01", data)).toBe("");
    expect(getActiveTariffId("c3", "2025-06-01", data)).toBe("");
  });
});

describe("backupDataFile", () => {
  beforeEach(() => {
    fs.rmSync(BACKUP_DIR, { recursive: true, force: true });
    fs.rmSync(DATA_FILE, { force: true });
  });

  it("does nothing before the data file exists", () => {
    expect(backupDataFile(new Date(2026, 11, 7))).toBeNull();
  });

  it("saves one copy per day, and a forced backup replaces today's copy", () => {
    const data = readData();
    const first = backupDataFile(new Date(2026, 11, 7, 9));
    expect(first).toBe(path.join(BACKUP_DIR, "app-data-2026-12-07.json"));
    expect(fs.readFileSync(first!, "utf-8")).toBe(fs.readFileSync(DATA_FILE, "utf-8"));

    data.customers.push({ id: "c-new" } as AppData["customers"][number]);
    writeData(data);
    expect(backupDataFile(new Date(2026, 11, 7, 18))).toBeNull();
    expect(JSON.parse(fs.readFileSync(first!, "utf-8")).customers).toHaveLength(0);

    backupDataFile(new Date(2026, 11, 7, 18), true);
    expect(JSON.parse(fs.readFileSync(first!, "utf-8")).customers).toHaveLength(1);
  });

  it(`keeps only the newest ${DAILY_BACKUPS_KEPT} daily copies`, () => {
    readData();
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    fs.writeFileSync(path.join(BACKUP_DIR, "app-data-before-import-x.json"), "{}");
    for (let day = 1; day <= DAILY_BACKUPS_KEPT + 3; day++) backupDataFile(new Date(2026, 0, day));
    const names = fs.readdirSync(BACKUP_DIR).sort();
    expect(names).toHaveLength(DAILY_BACKUPS_KEPT + 1);
    expect(names).toContain("app-data-before-import-x.json");
    expect(names).not.toContain("app-data-2026-01-03.json");
    expect(names).toContain("app-data-2026-01-04.json");
    expect(listBackups()).toHaveLength(DAILY_BACKUPS_KEPT + 1);
  });
});

describe("exportData / importData", () => {
  beforeEach(() => {
    fs.rmSync(BACKUP_DIR, { recursive: true, force: true });
    fs.rmSync(DATA_FILE, { force: true });
  });

  it("exports everything except the login settings", () => {
    const data = readData();
    data.authSettings.passwordHash = "secret-hash";
    data.meterReadings.push(reading("r1", "2026-01-01T00:00:00.000Z"));
    writeData(data);
    const exported = exportData() as Record<string, unknown>;
    expect(exported.authSettings).toBeUndefined();
    expect(exported.meterReadings).toHaveLength(1);
    expect(JSON.stringify(exported)).not.toContain("secret-hash");
  });

  it("replaces the data, keeps the current password and backs up what was there", () => {
    const data = readData();
    data.authSettings.passwordHash = "current-hash";
    data.meterReadings.push(reading("r-old", "2026-01-01T00:00:00.000Z"));
    writeData(data);
    const before = fs.readFileSync(DATA_FILE, "utf-8");

    const result = importData({
      customers: [{ id: "c1" }],
      meterReadings: [reading("r1", "2026-02-01T00:00:00.000Z"), reading("r2", "2026-03-01T00:00:00.000Z")],
      bills: [],
      authSettings: { passwordHash: "imported-hash" },
      branding: { companyName: "Imported Co" },
    });

    expect(result.counts).toMatchObject({ customers: 1, meterReadings: 2, bills: 0, meters: 0 });
    expect(fs.readFileSync(result.backupFile, "utf-8")).toBe(before);
    const after = readData();
    expect(after.meterReadings.map((r) => r.id)).toEqual(["r1", "r2"]);
    expect(after.authSettings.passwordHash).toBe("current-hash");
    expect(after.branding.companyName).toBe("Imported Co");
    expect(after.schedulerSettings).toBeDefined();
  });

  it("accepts a backup with a reading whose value was saved as null", () => {
    const bad = { ...reading("r1", "2026-02-01T00:00:00.000Z"), tariff1Kwh: null };
    expect(importData({ customers: [], meterReadings: [bad] }).counts.meterReadings).toBe(1);
  });

  it("drops bill PDF paths the app could not have written", () => {
    const bill = (id: string, pdfFilePath: string) => ({
      id, customerId: "c1", status: "draft", generatedAt: "2026-01-01", billingPeriodEnd: "2026-01-01", total: 1, pdfFilePath,
    });
    const own = path.join(DATA_DIR, "pdfs", "b1.pdf");
    importData({
      customers: [],
      meterReadings: [],
      bills: [bill("b1", own), bill("b2", path.join(DATA_DIR, "app-data.json")), bill("b3", "b3.pdf")],
    });
    expect(readData().bills.map((b) => b.pdfFilePath)).toEqual([own, undefined, undefined]);
  });

  it.each([
    ["not an object", [1, 2]],
    ["missing customers", { meterReadings: [] }],
    ["a non-list field", { customers: [], meterReadings: [], bills: "nope" }],
    ["a null entry", { customers: [null], meterReadings: [] }],
    ["a bill without a total", { customers: [], meterReadings: [], bills: [{ id: "b1", customerId: "c1", status: "draft", generatedAt: "2026-01-01", billingPeriodEnd: "2026-01-01" }] }],
  ])("rejects a file that is %s and leaves the data alone", (_label, raw) => {
    readData();
    const before = fs.readFileSync(DATA_FILE, "utf-8");
    expect(() => importData(raw)).toThrow();
    expect(fs.readFileSync(DATA_FILE, "utf-8")).toBe(before);
  });
});
