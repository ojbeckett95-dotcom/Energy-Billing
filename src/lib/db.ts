import fs from "fs";
import path from "path";
import crypto from "crypto";
import { compareReadingDates, readingDateWithin, readingTime, serverDate, toServerReadingDate } from "./reading-dates";
import type { AppData, AuthSettings, Bill, BrandingSettings, EmailSettings, MeterReading, SchedulerSettings, BillSegment } from "./types";


const DATA_DIR = process.env.DATA_DIR ?? path.join(process.cwd(), "data");
const DATA_FILE = path.join(DATA_DIR, "app-data.json");

const DEFAULT_BRANDING: BrandingSettings = {
  companyName: "Your Energy Company",
  companyAddress: "123 Business Street, City, County, AB1 2CD",
  companyPhone: "01234 567890",
  companyEmail: "billing@yourcompany.com",
  companyWebsite: "www.yourcompany.com",
  companyRegistration: "",
  vatNumber: "",
  logoBase64: "",
  primaryColor: "#1e40af",
  secondaryColor: "#1e3a5f",
  accentColor: "#3b82f6",
  footerText: "Thank you for your business. Payment is due within the terms stated above.",
  paymentTermsDays: 14,
  bankName: "",
  bankAccountName: "",
  bankSortCode: "",
  bankAccountNumber: "",
  bankIban: "",
};

const DEFAULT_EMAIL_SETTINGS: EmailSettings = {
  smtpHost: "",
  smtpPort: 587,
  smtpSecure: false,
  smtpUser: "",
  smtpPassword: "",
  fromAddress: "",
  fromName: "Energy Billing",
  subjectTemplate: "Your Energy Bill - {{billingPeriod}}",
  bodyTemplate: `Dear {{customerName}},

Please find attached your energy bill for {{billingPeriod}}.

Total Due: {{total}}
Due Date: {{dueDate}}

If you have any questions, please do not hesitate to contact us.

Kind regards,
{{companyName}}`,
  autoSendEnabled: false,
  autoSendDay: 1,
  bccAddress: "",
};

const DEFAULT_SCHEDULER_SETTINGS: SchedulerSettings = {
  autoReadingsEnabled: false,
  autoReadingIntervalMinutes: 60,
  autoBillingEnabled: false,
  autoBillingMode: "day-of-month",
  autoBillingDayOfMonth: 1,
  autoBillingIntervalDays: 30,
  autoBillingSendEmail: false,
  autoBillingTimeOfDay: "09:00",
  pdfStoragePath: "",
  serverPort: 3001,
  allowNetworkAccess: false,
  readingsArchiveMonths: 0,
};

function makeDefaultAuthSettings(): AuthSettings {
  return { sessionSecret: crypto.randomBytes(32).toString("hex") };
}

/** Every call returns a fresh object graph, so callers can never mutate shared defaults. */
function makeDefaultData(): AppData {
  return {
    customers: [],
    meters: [],
    tariffRates: [],
    meterReadings: [],
    bills: [],
    customerTariffSchedules: [],
    branding: { ...DEFAULT_BRANDING },
    emailSettings: { ...DEFAULT_EMAIL_SETTINGS },
    schedulerSettings: { ...DEFAULT_SCHEDULER_SETTINGS },
    authSettings: makeDefaultAuthSettings(),
    meterReadingFailures: [],
  };
}

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

export class DataCorruptError extends Error {
  constructor(readonly quarantineFile: string, cause: unknown) {
    super(
      `${DATA_FILE} could not be parsed and was moved to ${quarantineFile}. ` +
      `Restore a backup or repair that file, then restart.`,
      { cause }
    );
    this.name = "DataCorruptError";
  }
}

/** Moves an unreadable data file aside so a later write cannot silently destroy it. */
function quarantine(err: unknown): never {
  const target = `${DATA_FILE}.corrupt-${Date.now()}`;
  try { fs.renameSync(DATA_FILE, target); } catch { /* keep the original error */ }
  throw new DataCorruptError(target, err);
}

export function readData(): AppData {
  ensureDataDir();
  if (!fs.existsSync(DATA_FILE)) {
    const fresh = makeDefaultData();
    writeData(fresh);
    return fresh;
  }

  let parsed: Partial<AppData>;
  try {
    parsed = JSON.parse(fs.readFileSync(DATA_FILE, "utf-8")) as Partial<AppData>;
  } catch (err) {
    quarantine(err);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    quarantine(new Error("data file does not contain a JSON object"));
  }

  return normalizeData(parsed);
}

/** Stores the reading date in server time (older readings were saved in UTC, or in local time without an offset). */
function toServerReadingTime(r: MeterReading): MeterReading {
  const readingDate = typeof r.readingDate === "string" ? toServerReadingDate(r.readingDate) : undefined;
  return readingDate && readingDate !== r.readingDate ? { ...r, readingDate } : r;
}

/** Fills in defaults for any keys missing from a parsed data file. */
function normalizeData(parsed: Partial<AppData>): AppData {
  const defaults = makeDefaultData();
  return {
    customers: parsed.customers ?? [],
    meters: parsed.meters ?? [],
    tariffRates: parsed.tariffRates ?? [],
    meterReadings: (parsed.meterReadings ?? []).map(toServerReadingTime),
    bills: parsed.bills ?? [],
    customerTariffSchedules: parsed.customerTariffSchedules ?? [],
    branding: { ...defaults.branding, ...(parsed.branding ?? {}) },
    emailSettings: { ...defaults.emailSettings, ...(parsed.emailSettings ?? {}) },
    schedulerSettings: { ...defaults.schedulerSettings, ...(parsed.schedulerSettings ?? {}) },
    authSettings: { ...defaults.authSettings, ...(parsed.authSettings ?? {}) },
    meterReadingFailures: parsed.meterReadingFailures ?? [],
  };
}

/** Writes via a temp file + rename so a crash mid-write cannot truncate the data file. */
export function writeData(data: AppData): void {
  ensureDataDir();
  const tmp = path.join(DATA_DIR, `.app-data.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2), "utf-8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmp, DATA_FILE);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    throw err;
  }
}

/** Read–modify–write under an exclusive lock, so concurrent writers (app + scheduler)
 *  cannot overwrite each other's changes with a stale snapshot. */
export function updateData<T>(mutate: (data: AppData) => T): T {
  ensureDataDir();
  const release = acquireLock();
  try {
    const data = readData();
    const result = mutate(data);
    writeData(data);
    return result;
  } finally {
    release();
  }
}

const LOCK_FILE = path.join(DATA_DIR, "app-data.lock");
const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 10_000;

function acquireLock(): () => void {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(LOCK_FILE, "wx");
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return () => { try { fs.unlinkSync(LOCK_FILE); } catch { /* already gone */ } };
    } catch {
      // Reclaim a lock left behind by a process that died mid-write.
      try {
        if (Date.now() - fs.statSync(LOCK_FILE).mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(LOCK_FILE);
          continue;
        }
      } catch { /* lock vanished, retry */ }

      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${LOCK_FILE}`);
      // Busy-wait briefly: all callers here are synchronous.
      const until = Date.now() + 25;
      while (Date.now() < until) { /* spin */ }
    }
  }
}

/** Removes readings' links to bills that are being deleted. A reading that is still another
 *  bill's opening or closing reading is linked to that bill instead, so it stays protected
 *  from editing, deletion and scheduler replacement. */
export function unlinkDeletedBills(data: AppData, deletedIds: ReadonlySet<string>): void {
  const endpointBill = new Map<string, string>();
  for (const b of data.bills) {
    if (deletedIds.has(b.id)) continue;
    endpointBill.set(b.openingReadingId, b.id);
    endpointBill.set(b.closingReadingId, b.id);
  }
  data.meterReadings = data.meterReadings.map((r) => {
    if (!r.billedInBillId || !deletedIds.has(r.billedInBillId)) return r;
    const keep = endpointBill.get(r.id);
    if (keep) return { ...r, billedInBillId: keep };
    const { billedInBillId: _, ...rest } = r;
    return rest;
  });
}

export function generateId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

/** Generates a human-readable bill ID: {accountNumber}-{last5ofSerial}-{DDMMYYYY},
 *  suffixed with -2, -3, … when that ID is already taken. */
export function generateBillId(
  accountNumber: string,
  serialNumber: string | undefined,
  date: Date,
  takenIds: Iterable<string> = []
): string {
  const acc = accountNumber.replace(/[^a-zA-Z0-9]/g, "").toUpperCase() || "ACCT";
  const serial = (serialNumber ?? "").replace(/[^a-zA-Z0-9]/g, "").slice(-5).toUpperCase() || "XXXXX";
  const dd = String(date.getDate()).padStart(2, "0");
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const yyyy = date.getFullYear();
  const base = `${acc}-${serial}-${dd}${mm}${yyyy}`;

  const taken = new Set(takenIds);
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Saves PDF bytes to a file in the configured storage directory.
 *  Returns the absolute path of the saved file. */
export function saveBillPDFToFile(billId: string, pdfBytes: Uint8Array, storagePath: string): string {
  const dir = path.isAbsolute(storagePath)
    ? storagePath
    : path.join(process.cwd(), storagePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const filePath = path.join(dir, `${billId}.pdf`);
  fs.writeFileSync(filePath, pdfBytes);
  return filePath;
}

// ── Backups ──────────────────────────────────────────────────────────────────

export const BACKUP_DIR = path.join(DATA_DIR, "backups");
export const DAILY_BACKUPS_KEPT = 14;
const DAILY_BACKUP_RE = /^app-data-(\d{4}-\d{2}-\d{2})\.json$/;

export interface BackupInfo { name: string; size: number; createdAt: string }

function localDateStr(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function copyDataFileTo(target: string): void {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const tmp = `${target}.tmp`;
  fs.copyFileSync(DATA_FILE, tmp);
  fs.renameSync(tmp, target);
}

/** Copies app-data.json to backups/app-data-YYYY-MM-DD.json unless today's copy exists
 *  (or `force`), then deletes daily copies beyond the newest DAILY_BACKUPS_KEPT.
 *  Returns the backup's path, or null when nothing was written. */
export function backupDataFile(now = new Date(), force = false): string | null {
  if (!fs.existsSync(DATA_FILE)) return null;
  const target = path.join(BACKUP_DIR, `app-data-${localDateStr(now)}.json`);
  if (!force && fs.existsSync(target)) return null;
  const release = acquireLock();
  try {
    copyDataFileTo(target);
  } finally {
    release();
  }
  const daily = fs.readdirSync(BACKUP_DIR).filter((f) => DAILY_BACKUP_RE.test(f)).sort();
  for (const old of daily.slice(0, Math.max(0, daily.length - DAILY_BACKUPS_KEPT))) {
    try { fs.unlinkSync(path.join(BACKUP_DIR, old)); } catch { /* best effort */ }
  }
  return target;
}

/** Backups in the backups folder, newest first. */
export function listBackups(): BackupInfo[] {
  if (!fs.existsSync(BACKUP_DIR)) return [];
  return fs.readdirSync(BACKUP_DIR)
    .filter((f) => f.endsWith(".json"))
    .map((name) => {
      const stat = fs.statSync(path.join(BACKUP_DIR, name));
      return { name, size: stat.size, createdAt: stat.mtime.toISOString() };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

const IMPORT_ARRAY_KEYS = ["customers", "meters", "tariffRates", "meterReadings", "bills", "customerTariffSchedules"] as const;

/** Fields the pages and billing code read without checking, per list. */
const IMPORT_REQUIRED_FIELDS: Partial<Record<(typeof IMPORT_ARRAY_KEYS)[number], Record<string, "string" | "number">>> = {
  meterReadings: { customerId: "string", readingDate: "string" },
  bills: { customerId: "string", status: "string", generatedAt: "string", billingPeriodEnd: "string", total: "number" },
};

/** The data file's contents for export, without the login password hash and session secret. */
export function exportData(): Omit<AppData, "authSettings"> {
  const { authSettings: _, ...rest } = readData();
  return rest;
}

/** Replaces all data with an exported/backup file's contents. The current data is first
 *  copied to backups/app-data-before-import-<time>.json, and the current login password
 *  and session are kept, so the import cannot lock anyone out. */
export function importData(raw: unknown): { counts: Record<string, number>; backupFile: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("The file does not contain Energy Billing data");
  }
  const parsed = raw as Record<string, unknown>;
  if (!Array.isArray(parsed.customers) || !Array.isArray(parsed.meterReadings)) {
    throw new Error("The file does not contain Energy Billing data (no customers or meter readings)");
  }
  for (const key of IMPORT_ARRAY_KEYS) {
    if (parsed[key] !== undefined && !Array.isArray(parsed[key])) throw new Error(`"${key}" must be a list`);
    const required = { id: "string", ...IMPORT_REQUIRED_FIELDS[key] };
    ((parsed[key] ?? []) as unknown[]).forEach((item, i) => {
      const entry = item as Record<string, unknown> | null;
      const bad = !entry || typeof entry !== "object" || Array.isArray(entry)
        || Object.entries(required).some(([field, type]) => typeof entry[field] !== type);
      if (bad) throw new Error(`"${key}" entry ${i + 1} is missing required fields`);
    });
  }

  ensureDataDir();
  const release = acquireLock();
  try {
    const current = readData();
    const backupFile = path.join(BACKUP_DIR, `app-data-before-import-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    if (fs.existsSync(DATA_FILE)) copyDataFileTo(backupFile);
    const imported = normalizeData(parsed as Partial<AppData>);
    imported.authSettings = current.authSettings;
    // PDF download and bill deletion use pdfFilePath directly, so only keep paths this app
    // could have written (<storage dir>/<bill id>.pdf); other bills fall back to pdfBase64.
    for (const bill of imported.bills) {
      if (bill.pdfFilePath && (!path.isAbsolute(bill.pdfFilePath) || path.basename(bill.pdfFilePath) !== `${bill.id}.pdf`)) {
        delete bill.pdfFilePath;
      }
    }
    writeData(imported);
    return {
      counts: Object.fromEntries(IMPORT_ARRAY_KEYS.map((k) => [k, imported[k].length])),
      backupFile,
    };
  } finally {
    release();
  }
}

const ARCHIVE_FILE = path.join(DATA_DIR, "readings-archive.json");

/** Moves readings older than `months` months to a separate archive file.
 *  Returns how many readings were moved and the archive file path. */
export function archiveOldReadings(months: number): { archived: number; archiveFile: string } {
  if (months <= 0) return { archived: 0, archiveFile: "" };

  const cutoff = new Date();
  cutoff.setMonth(cutoff.getMonth() - months);
  const cutoffStr = serverDate(cutoff);

  return updateData((data) => {
    // Only readings before each meter's latest bill closing reading are archived: that reading opens
    // the next bill, and later ones are unbilled (and may mark tariff changes for that bill).
    const billedBefore = new Map<string, number>();
    for (const key of new Set(data.bills.flatMap(b => b.meterId ? [JSON.stringify([b.customerId, b.meterId])] : []))) {
      const [customerId, meterId] = JSON.parse(key) as [string, string];
      const closingId = nextBillStart(data, customerId, meterId, []).latestBill?.closingReadingId;
      const closing = data.meterReadings.find(r => r.id === closingId);
      if (closing) billedBefore.set(meterId, Math.max(billedBefore.get(meterId) ?? -Infinity, readingTime(closing.readingDate)));
    }
    const archivable = (r: MeterReading) => r.readingDate.substring(0, 10) < cutoffStr
      && r.meterId !== undefined && readingTime(r.readingDate) < (billedBefore.get(r.meterId) ?? -Infinity);
    const toArchive = data.meterReadings.filter(archivable);
    const toKeep   = data.meterReadings.filter(r => !archivable(r));

    if (toArchive.length === 0) return { archived: 0, archiveFile: ARCHIVE_FILE };

    // Load existing archive and deduplicate by id
    let existing: MeterReading[] = [];
    if (fs.existsSync(ARCHIVE_FILE)) {
      try { existing = JSON.parse(fs.readFileSync(ARCHIVE_FILE, "utf-8")); } catch { /* ignore */ }
    }
    const existingIds = new Set(existing.map(r => r.id));
    const newEntries  = toArchive.filter(r => !existingIds.has(r.id));

    const archiveTmp = `${ARCHIVE_FILE}.tmp`;
    fs.writeFileSync(archiveTmp, JSON.stringify([...existing, ...newEntries], null, 2), "utf-8");
    fs.renameSync(archiveTmp, ARCHIVE_FILE);

    data.meterReadings = toKeep;

    return { archived: newEntries.length, archiveFile: ARCHIVE_FILE };
  });
}

/** Where the meter's next bill starts. The opening reading is the latest bill closing reading
 *  (or the meter's first reading); standing charges are already paid up to `standingFrom`, the
 *  latest bill end date, which a standing-charge-only bill moves past that reading.
 *  `meterReadings` are the meter's readings, oldest first. */
export function nextBillStart(
  data: AppData,
  customerId: string,
  meterId: string,
  meterReadings: MeterReading[],
): { latestBill?: Bill; openingReading: MeterReading; standingFrom?: string } {
  const closingTime = (b: Bill) => readingTime(data.meterReadings.find(r => r.id === b.closingReadingId)?.readingDate ?? "");
  const bills = data.bills.filter(b => b.customerId === customerId && b.meterId === meterId);
  const latestBill = [...bills]
    .sort((a, b) => closingTime(b) - closingTime(a)
      || b.billingPeriodEnd.localeCompare(a.billingPeriodEnd)
      || b.generatedAt.localeCompare(a.generatedAt))[0];
  const closing = latestBill && data.meterReadings.find(r => r.id === latestBill.closingReadingId);
  const standingFrom = bills.length
    ? bills.map(b => b.billingPeriodEnd.substring(0, 10)).sort().at(-1)
    : undefined;
  return { latestBill, openingReading: closing ?? meterReadings[0], standingFrom };
}

/** A same-day bill charges its day, so the bill that opens at its closing reading on that day
 *  starts counting standing-charge days from the next day. Older same-day bills charged no
 *  day, unless an earlier same-day bill that day already had. */
export function firstDayAlreadyCharged(
  data: AppData,
  openingReadingId: string,
  billingPeriodStart: string,
  seen: Set<string> = new Set(),
): boolean {
  const prev = data.bills.find(b => b.closingReadingId === openingReadingId && !seen.has(b.id)
    && b.billingPeriodStart === b.billingPeriodEnd && b.billingPeriodEnd === billingPeriodStart);
  if (!prev) return false;
  seen.add(prev.id);
  return prev.standingCharge > 0 || firstDayAlreadyCharged(data, prev.openingReadingId, billingPeriodStart, seen);
}

/** Returns the tariff rate ID active for a customer on a given date (YYYY-MM-DD).
 *  Looks at per-customer scheduled changes first, falls back to customer.tariffPlanId. */
export function getActiveTariffId(customerId: string, date: string, data: AppData): string {
  const schedule = data.customerTariffSchedules
    .filter(s => s.customerId === customerId && s.effectiveFrom <= date)
    .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))[0];
  if (schedule) return schedule.tariffRateId;
  return data.customers.find(c => c.id === customerId)?.tariffPlanId ?? "";
}

export interface BillingSegmentResult {
  segments: BillSegment[];
  tariff1Usage: number;
  tariff2Usage: number;
  tariff3Usage?: number;
  tariff4Usage?: number;
  tariff1Cost: number;
  tariff2Cost: number;
  tariff3Cost?: number;
  tariff4Cost?: number;
  standingCharge: number;
  billingDays: number;
  subtotal: number;
  vat: number;
  total: number;
}

/**
 * Splits a billing period into tariff-rate segments when the customer has
 * scheduled tariff changes within the period. Returns usage/cost per segment
 * and the consolidated totals. If no tariff changes occur, returns a single
 * segment with the tariff active at billingPeriodStart.
 */
export function calculateSegmentedBill(
  customerId: string,
  meterId: string | undefined,
  billingPeriodStart: string,
  billingPeriodEnd: string,
  openingReading: MeterReading,
  closingReading: MeterReading,
  data: AppData,
  tariffOverrideId?: string,
  standingFrom?: string,
): BillingSegmentResult | { error: string } {
  if (openingReading.id === closingReading.id) {
    return { error: "Opening and closing readings are the same" };
  }

  // Boundary readings come from the billed meter (or the endpoints' common meter when
  // none was chosen), and only from between the opening and closing readings.
  const scopeMeterId = meterId ?? (openingReading.meterId === closingReading.meterId ? openingReading.meterId : undefined);
  const meterReadings = data.meterReadings
    .filter(r => r.meterId === scopeMeterId && (scopeMeterId !== undefined || r.customerId === customerId))
    .filter(r => readingDateWithin(r.readingDate, openingReading.readingDate, closingReading.readingDate))
    .sort((a, b) => compareReadingDates(a.readingDate, b.readingDate));

  // Tariff schedule changes within the billing period (none when a tariff is forced)
  const changes = tariffOverrideId ? [] : data.customerTariffSchedules
    .filter(s => s.customerId === customerId && s.effectiveFrom > billingPeriodStart && s.effectiveFrom <= billingPeriodEnd)
    .sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));

  // Each change's boundary is the first reading on or after its date, so no usage is lost
  // when the midnight reading is missing. boundaries.length === changes.length + 2.
  const boundaries: MeterReading[] = [openingReading];
  for (const change of changes) {
    boundaries.push(meterReadings.find(r => r.readingDate.substring(0, 10) >= change.effectiveFrom) ?? closingReading);
  }
  boundaries.push(closingReading);

  let firstDayCharged = firstDayAlreadyCharged(data, openingReading.id, standingFrom ?? billingPeriodStart);
  const segments: BillSegment[] = [];
  let totalT1Usage = 0, totalT2Usage = 0, totalT3Usage = 0, totalT4Usage = 0;
  let totalT1Cost = 0, totalT2Cost = 0, totalT3Cost = 0, totalT4Cost = 0;
  let totalStandingCharge = 0, totalVat = 0;

  for (let i = 0; i < boundaries.length - 1; i++) {
    const segOpening = boundaries[i];
    const segClosing = boundaries[i + 1];

    const periodStart = i === 0 ? billingPeriodStart : changes[i - 1].effectiveFrom;
    const periodEnd = i === boundaries.length - 2 ? billingPeriodEnd : changes[i].effectiveFrom;
    // Keep zero-usage segments that span days (standing charge) and same-day segments with usage
    if (periodStart > periodEnd || (periodStart === periodEnd && segOpening.id === segClosing.id)) continue;

    const tariffId = tariffOverrideId ?? getActiveTariffId(customerId, periodStart, data);
    const tariff = data.tariffRates.find(t => t.id === tariffId);
    if (!tariff) return { error: `No tariff plan assigned for period starting ${periodStart}` };

    // Standing charges run from `standingFrom` when given (usage segments still follow the readings).
    // A same-day bill is charged one day; a same-day segment inside a longer bill none.
    const chargeFrom = standingFrom === undefined ? periodStart
      : i === 0 || standingFrom > periodStart ? standingFrom : periodStart;
    let days = Math.max(0, Math.ceil(
      (new Date(periodEnd).getTime() - new Date(chargeFrom).getTime()) / (1000 * 60 * 60 * 24),
    ));
    if (billingPeriodStart === billingPeriodEnd && chargeFrom === billingPeriodStart) days = 1;
    if (firstDayCharged && days > 0) {
      days--;
      firstDayCharged = false;
    }
    let sT1Usage = 0, sT2Usage = 0, sT3Usage = 0, sT4Usage = 0;

    if (segOpening.id !== segClosing.id) {
      sT1Usage = Math.max(0, segClosing.tariff1Kwh - segOpening.tariff1Kwh);
      sT2Usage = tariff.tariff2Enabled !== false
        ? Math.max(0, segClosing.tariff2Kwh - segOpening.tariff2Kwh) : 0;
      sT3Usage = tariff.tariff3Enabled
        ? Math.max(0, (segClosing.tariff3Kwh ?? 0) - (segOpening.tariff3Kwh ?? 0)) : 0;
      sT4Usage = tariff.tariff4Enabled
        ? Math.max(0, (segClosing.tariff4Kwh ?? 0) - (segOpening.tariff4Kwh ?? 0)) : 0;
    }

    const sT1Cost = sT1Usage * tariff.tariff1RatePerKwh;
    const sT2Cost = sT2Usage * tariff.tariff2RatePerKwh;
    const sT3Cost = sT3Usage * (tariff.tariff3RatePerKwh ?? 0);
    const sT4Cost = sT4Usage * (tariff.tariff4RatePerKwh ?? 0);
    const sStandingCharge = days * tariff.standingChargePerDay;
    const sVat = (sT1Cost + sT2Cost + sT3Cost + sT4Cost + sStandingCharge) * (tariff.vatRate / 100);

    totalT1Usage += sT1Usage;
    totalT2Usage += sT2Usage;
    totalT3Usage += sT3Usage;
    totalT4Usage += sT4Usage;
    totalT1Cost += sT1Cost;
    totalT2Cost += sT2Cost;
    totalT3Cost += sT3Cost;
    totalT4Cost += sT4Cost;
    totalStandingCharge += sStandingCharge;
    totalVat += sVat;

    segments.push({
      tariffRateId: tariff.id,
      tariffName: tariff.name,
      periodStart,
      periodEnd,
      days,
      tariff1Usage: sT1Usage,
      tariff2Usage: sT2Usage,
      ...(tariff.tariff3Enabled && { tariff3Usage: sT3Usage }),
      ...(tariff.tariff4Enabled && { tariff4Usage: sT4Usage }),
      tariff1Cost: sT1Cost,
      tariff2Cost: sT2Cost,
      ...(tariff.tariff3Enabled && { tariff3Cost: sT3Cost }),
      ...(tariff.tariff4Enabled && { tariff4Cost: sT4Cost }),
      standingCharge: sStandingCharge,
      vatRate: tariff.vatRate,
      vat: sVat,
      tariff1RatePerKwh: tariff.tariff1RatePerKwh,
      tariff2RatePerKwh: tariff.tariff2RatePerKwh,
      ...(tariff.tariff3Enabled && { tariff3RatePerKwh: tariff.tariff3RatePerKwh }),
      ...(tariff.tariff4Enabled && { tariff4RatePerKwh: tariff.tariff4RatePerKwh }),
      standingChargePerDay: tariff.standingChargePerDay,
      tariff1Label: tariff.tariff1Label,
      tariff2Label: tariff.tariff2Label,
      ...(tariff.tariff3Enabled && { tariff3Label: tariff.tariff3Label }),
      ...(tariff.tariff4Enabled && { tariff4Label: tariff.tariff4Label }),
    });
  }

  if (segments.length === 0) return { error: "No billable period between the selected readings" };

  const subtotal = totalT1Cost + totalT2Cost + totalT3Cost + totalT4Cost + totalStandingCharge;
  const hasT3 = segments.some(s => s.tariff3Usage !== undefined);
  const hasT4 = segments.some(s => s.tariff4Usage !== undefined);

  return {
    segments,
    tariff1Usage: totalT1Usage,
    tariff2Usage: totalT2Usage,
    ...(hasT3 && { tariff3Usage: totalT3Usage, tariff3Cost: totalT3Cost }),
    ...(hasT4 && { tariff4Usage: totalT4Usage, tariff4Cost: totalT4Cost }),
    tariff1Cost: totalT1Cost,
    tariff2Cost: totalT2Cost,
    standingCharge: totalStandingCharge,
    billingDays: segments.reduce((n, s) => n + s.days, 0),
    subtotal,
    vat: totalVat,
    total: subtotal + totalVat,
  };
}

