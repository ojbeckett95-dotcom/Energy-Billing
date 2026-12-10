// Background scheduler: auto meter readings + auto billing
// Run with: bun run scheduler.ts

import { readData, updateData, backupDataFile, generateBillId, generateId, getActiveTariffId, saveBillPDFToFile, calculateSegmentedBill, firstDayAlreadyCharged } from "./src/lib/db";
import { readMeterTCP, writeTimeTCP, writeNightRateTCP } from "./src/lib/modbus";
import { applyMeterOffsets, hasOffsets } from "./src/lib/meter-offsets";
import { addAutoReading, checkReadingSanity, latestReadingForMeter, mapWithConcurrency, mergeMeterFailures } from "./src/lib/readings";
import { generateBillPDF } from "./src/lib/pdf-generator";
import { compareReadingDates, readingDateWithin, readingTime, serverDate, toServerTime } from "./src/lib/reading-dates";
import { sendBillEmail, sendBillEmailFailureNotification } from "./src/lib/email";
import type { Bill, MeterReading, Customer, SchedulerSettings, TariffRate, AppData, Meter } from "./src/lib/types";

const CHECK_INTERVAL_MS = 60_000; // check every minute
const POLL_CONCURRENCY = 10;      // meters read/written at the same time
let lastTimeSyncHour = -1; // tracks last hour we sent time to meters
let lastReadingDate = "";  // YYYY-MM-DD — tracks date change so we force a midnight reading

async function runAutoReadings() {
  const data = readData();
  if (!data.schedulerSettings.autoReadingsEnabled) return;

  const now = new Date();
  const todayDateStr = serverDate(now);

  // Force a reading when the date has changed (midnight boundary) to capture
  // the meter state at the tariff-change boundary.
  const isDateChange = lastReadingDate !== "" && lastReadingDate !== todayDateStr;

  if (!isDateChange) {
    const lastRun = data.schedulerSettings.lastAutoReadAt
      ? new Date(data.schedulerSettings.lastAutoReadAt)
      : null;
    const intervalMs = data.schedulerSettings.autoReadingIntervalMinutes * 60_000;
    if (lastRun && now.getTime() - lastRun.getTime() < intervalMs) return;
  }

  const meters = data.meters;
  console.log(`[scheduler] Auto-readings: polling ${meters.length} meter(s)...`);

  type PollResult =
    | { meter: Meter; raw: Pick<MeterReading, "tariff1Kwh" | "tariff2Kwh" | "tariff3Kwh" | "tariff4Kwh"> }
    | { meter: Meter; error: string };

  const polled = meters.filter((meter) => {
    if (meter.customerId) return true;
    console.warn(`[scheduler]   skip ${meter.name}${meter.serialNumber ? ` (${meter.serialNumber})` : ""}: no customer assigned`);
    return false;
  });

  // Read meters in parallel so one unreachable meter's timeout doesn't hold up the rest.
  const results = await mapWithConcurrency(polled, POLL_CONCURRENCY, async (meter): Promise<PollResult> => {
    try {
      const result = await readMeterTCP(
        meter.meterIp,
        meter.meterPort || 502,
        meter.meterUnitId || 1,
        5000,
        meter.meterT1Register,
        meter.meterT2Register,
        meter.registerType,
        meter.dataType,
        meter.meterT3Register,
        meter.meterT4Register,
        meter.registerUnit,
      );
      if (result.success && result.tariff1Kwh !== undefined && result.tariff2Kwh !== undefined) {
        return {
          meter,
          raw: {
            tariff1Kwh: result.tariff1Kwh,
            tariff2Kwh: result.tariff2Kwh,
            ...(result.tariff3Kwh !== undefined && { tariff3Kwh: result.tariff3Kwh }),
            ...(result.tariff4Kwh !== undefined && { tariff4Kwh: result.tariff4Kwh }),
          },
        };
      }
      return { meter, error: result.error ?? "Unknown error" };
    } catch (err) {
      console.error(`[scheduler]   error reading ${meter.name}:`, err);
      return { meter, error: err instanceof Error ? err.message : "Unknown error" };
    }
  });

  let ok = 0;
  updateData((updated) => {
    const now = new Date();
    const timestamp = now.toISOString();
    const failures: Array<{ meterId: string; meterName: string; error: string }> = [];
    const recovered: string[] = [];
    const billEndpoints = new Set(updated.bills.flatMap((b) => [b.openingReadingId, b.closingReadingId]));
    for (const r of results) {
      const { meter } = r;
      if ("error" in r) {
        failures.push({ meterId: meter.id, meterName: meter.name, error: r.error });
        console.warn(`[scheduler]   ✗ ${meter.name}: ${r.error}`);
        continue;
      }
      // Use the latest saved offsets in case the meter was edited while polling
      const currentMeter = updated.meters.find((m) => m.id === meter.id) ?? meter;
      const reading: MeterReading = {
        id: generateId(),
        customerId: meter.customerId!,
        meterId: meter.id,
        readingDate: toServerTime(now),
        ...applyMeterOffsets(r.raw, currentMeter),
        readMethod: "modbus",
      };
      const rawNote = hasOffsets(currentMeter) ? ` (raw T1=${r.raw.tariff1Kwh} T2=${r.raw.tariff2Kwh}, offsets applied)` : "";
      const problem = checkReadingSanity(latestReadingForMeter(updated.meterReadings, meter.id), reading);
      if (problem) {
        const error = `Reading not saved: ${problem}. Check the meter's Register Unit and offsets; if the new value is right, enter it as a manual reading.`;
        failures.push({ meterId: meter.id, meterName: meter.name, error });
        console.warn(`[scheduler]   ✗ ${meter.name}: suspicious reading T1=${reading.tariff1Kwh} T2=${reading.tariff2Kwh} kWh${rawNote}: ${problem}`);
        continue;
      }
      const { readings, replaced } = addAutoReading(updated.meterReadings, reading, billEndpoints);
      updated.meterReadings = readings;
      recovered.push(meter.id);
      ok++;
      console.log(`[scheduler]   ✓ ${meter.name}: T1=${reading.tariff1Kwh} T2=${reading.tariff2Kwh} kWh${rawNote}${replaced ? " (unchanged, replaced previous reading)" : ""}`);
    }
    updated.schedulerSettings.lastAutoReadAt = timestamp;
    updated.meterReadingFailures = mergeMeterFailures(updated.meterReadingFailures ?? [], failures, recovered, timestamp);
  });
  lastReadingDate = todayDateStr;
  console.log(`[scheduler] Auto-readings done: ${ok}/${meters.length} succeeded`);
}

async function runTimeSync() {
  const now = new Date();
  const hour = now.getHours();
  const minute = now.getMinutes();

  // Only run at the top of each hour, once per hour
  if (minute !== 0 || hour === lastTimeSyncHour) return;

  const data = readData();
  const meters = data.meters.filter(m => m.hourRegister !== undefined || m.minuteRegister !== undefined);

  if (meters.length === 0) return;

  console.log(`[scheduler] Time sync: sending time to ${meters.length} meter(s)...`);
  let ok = 0;
  await mapWithConcurrency(meters, POLL_CONCURRENCY, async (meter) => {
    try {
      const result = await writeTimeTCP(
        meter.meterIp,
        meter.meterPort || 502,
        meter.meterUnitId || 1,
        meter.hourRegister,
        meter.minuteRegister,
      );
      if (result.success) {
        ok++;
      } else {
        console.warn(`[scheduler]   ✗ ${meter.name}: ${result.error}`);
      }
    } catch (err) {
      console.error(`[scheduler]   error syncing time to ${meter.name}:`, err);
    }
  });
  lastTimeSyncHour = hour;
  console.log(`[scheduler] Time sync done: ${ok}/${meters.length} succeeded`);
}

async function runNightRateSync() {
  const now = new Date();
  const hour = now.getHours();
  const minute = now.getMinutes();

  // Only run at the top of each hour
  if (minute !== 0) return;

  const data = readData();
  const meters = data.meters.filter(m =>
    m.nightRateStartHourRegister !== undefined ||
    m.nightRateStartMinuteRegister !== undefined ||
    m.nightRateEndHourRegister !== undefined ||
    m.nightRateEndMinuteRegister !== undefined
  );

  if (meters.length === 0) return;

  console.log(`[scheduler] Night rate sync: sending config to ${meters.length} meter(s)...`);
  let ok = 0;
  await mapWithConcurrency(meters, POLL_CONCURRENCY, async (meter) => {
    try {
      const result = await writeNightRateTCP(
        meter.meterIp,
        meter.meterPort || 502,
        meter.meterUnitId || 1,
        meter.nightRateStartHour,
        meter.nightRateStartMinute,
        meter.nightRateEndHour,
        meter.nightRateEndMinute,
        meter.nightRateStartHourRegister,
        meter.nightRateStartMinuteRegister,
        meter.nightRateEndHourRegister,
        meter.nightRateEndMinuteRegister,
      );
      if (result.success) {
        ok++;
      } else {
        console.warn(`[scheduler]   ✗ ${meter.name}: ${result.error}`);
      }
    } catch (err) {
      console.error(`[scheduler]   error syncing night rate to ${meter.name}:`, err);
    }
  });
  console.log(`[scheduler] Night rate sync done: ${ok}/${meters.length} succeeded`);
}

// Determine whether a customer should be auto-billed right now.
// Falls back to global SchedulerSettings when customer has no custom schedule.
function shouldBillCustomer(customer: Customer, settings: SchedulerSettings, today: Date, todayStr: string): boolean {
  if (customer.autoBillingEnabled === false) return false;

  const mode = customer.billingMode ?? settings.autoBillingMode ?? "day-of-month";
  const lastRun = customer.lastAutoBilledAt;

  if (mode === "weekly") {
    const dayOfWeek = customer.billingDayOfWeek ?? 1; // default Monday
    if (today.getDay() !== dayOfWeek) return false;
    if (lastRun) {
      const daysSince = (today.getTime() - new Date(lastRun).getTime()) / (1000 * 60 * 60 * 24);
      if (daysSince < 6) return false; // prevent double-billing on same week
    }
    return true;
  }

  if (mode === "interval-days") {
    const intervalDays = customer.billingIntervalDays ?? settings.autoBillingIntervalDays ?? 30;
    if (!lastRun) return true;
    const daysSinceLast = (today.getTime() - new Date(lastRun).getTime()) / (1000 * 60 * 60 * 24);
    return daysSinceLast >= intervalDays;
  }

  // day-of-month
  const billingDay = customer.billingDayOfMonth ?? settings.autoBillingDayOfMonth;
  const daysInMonth = new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate();
  const effectiveBillingDay = Math.min(billingDay, daysInMonth);
  const billingDayThisMonth = new Date(today.getFullYear(), today.getMonth(), effectiveBillingDay);
  const billingDayStr = serverDate(billingDayThisMonth);
  return today >= billingDayThisMonth && (!lastRun || lastRun < billingDayStr);
}

async function runAutoBilling() {
  const data = readData();
  if (!data.schedulerSettings.autoBillingEnabled) return;

  const today = new Date();
  const todayStr = serverDate(today);

  // Gate on time-of-day: only run at or after the configured time.
  // If the scheduled time was missed (e.g. app was off), it runs as soon as possible after.
  const billingTime = data.schedulerSettings.autoBillingTimeOfDay ?? "00:00";
  const [billHour, billMin] = billingTime.split(":").map(Number);
  if (today.getHours() < billHour || (today.getHours() === billHour && today.getMinutes() < billMin)) {
    return; // Not yet time today
  }

  const { customers, tariffRates, meterReadings, bills } = data;

  console.log(`[scheduler] Auto-billing: checking ${customers.length} customer(s)...`);
  let ok = 0;
  for (const customer of customers) {
    if (!shouldBillCustomer(customer, data.schedulerSettings, today, todayStr)) {
      continue; // not this customer's billing day
    }

    const customerMeters = data.meters.filter(m => m.customerId === customer.id);
    if (customerMeters.length === 0) {
      console.warn(`[scheduler]   skip ${customer.name}: no meters configured`);
      continue;
    }

    for (const meter of customerMeters) {
      try {
        // Filter readings by this meter
        const meterReadingsForBilling = meterReadings
          .filter(r => r.meterId === meter.id)
          .sort((a, b) => compareReadingDates(a.readingDate, b.readingDate));

        if (meterReadingsForBilling.length === 0) {
          console.warn(`[scheduler]   skip ${customer.name}/${meter.name}: no readings recorded`);
          continue;
        }

        // Find latest bill for this specific meter to determine opening reading
        const latestBill = bills
          .filter(b => b.customerId === customer.id && b.meterId === meter.id)
          .sort((a, b) => b.billingPeriodEnd.localeCompare(a.billingPeriodEnd))[0];

        const openingReading = latestBill
          ? (meterReadings.find(r => r.id === latestBill.closingReadingId) ?? meterReadingsForBilling[0])
          : meterReadingsForBilling[0];

        const closingReading = meterReadingsForBilling[meterReadingsForBilling.length - 1];

        // Determine billing period
        let billingPeriodStart: string;
        let billingPeriodEnd: string;

        if (openingReading.id === closingReading.id) {
          // No new reading since last bill — still bill for standing charge up to today
          billingPeriodStart = latestBill?.billingPeriodEnd ?? openingReading.readingDate.substring(0, 10);
          billingPeriodEnd = todayStr;
          if (billingPeriodStart >= billingPeriodEnd) {
            console.warn(`[scheduler]   skip ${customer.name}/${meter.name}: no new reading and period is 0 days`);
            continue;
          }
          console.log(`[scheduler]   note: ${customer.name}/${meter.name}: no new reading — billing standing charge only`);
        } else {
          billingPeriodStart = openingReading.readingDate.substring(0, 10);
          billingPeriodEnd = closingReading.readingDate.substring(0, 10);
        }

        // Use segmented billing to handle tariff changes within the period
        // (skip segmentation when standing-charge-only since there's no usage)
        if (openingReading.id === closingReading.id) {
          // Standing charge only — use the tariff active at period start
          const activeTariffId = getActiveTariffId(customer.id, billingPeriodStart, data);
          const tariff = activeTariffId ? tariffRates.find(t => t.id === activeTariffId) : undefined;
          if (!tariff) {
            console.warn(`[scheduler]   skip ${customer.name}/${meter.name}: no tariff plan assigned`);
            continue;
          }
          const billingDays = Math.ceil(
            (new Date(billingPeriodEnd).getTime() - new Date(billingPeriodStart).getTime()) /
              (1000 * 60 * 60 * 24),
          ) - (firstDayAlreadyCharged(data, openingReading.id, billingPeriodStart) ? 1 : 0);
          if (billingDays <= 0) {
            console.warn(`[scheduler]   skip ${customer.name}/${meter.name}: no new reading and period is 0 days`);
            continue;
          }
          const standingCharge = billingDays * tariff.standingChargePerDay;
          const subtotal = standingCharge;
          const vat = subtotal * (tariff.vatRate / 100);
          const total = subtotal + vat;

          const bill: Bill = {
            id: generateBillId(customer.accountNumber, meter.serialNumber, new Date()),
            customerId: customer.id, meterId: meter.id, tariffRateId: tariff.id,
            billingPeriodStart, billingPeriodEnd,
            openingReadingId: openingReading.id, closingReadingId: closingReading.id,
            tariff1Usage: 0, tariff2Usage: 0, tariff1Cost: 0, tariff2Cost: 0,
            standingCharge, subtotal, vat, total,
            status: "draft", generatedAt: new Date().toISOString(),
          };

          await finalizeBill(bill, customer, tariff, meter, meterReadingsForBilling, openingReading, closingReading, data, todayStr);
          ok++;
          continue;
        }

        const segResult = calculateSegmentedBill(
          customer.id,
          meter.id,
          billingPeriodStart,
          billingPeriodEnd,
          openingReading,
          closingReading,
          data,
        );

        if ("error" in segResult) {
          console.warn(`[scheduler]   skip ${customer.name}/${meter.name}: ${segResult.error}`);
          continue;
        }

        const { segments, tariff1Usage, tariff2Usage, tariff3Usage, tariff4Usage,
                tariff1Cost, tariff2Cost, tariff3Cost, tariff4Cost,
                standingCharge, subtotal, vat, total } = segResult;

        const activeTariffId = segments[0]?.tariffRateId ?? "";
        const tariff = tariffRates.find(t => t.id === activeTariffId);

        const generatedAt = new Date();
        const bill: Bill = {
          id: generateBillId(customer.accountNumber, meter.serialNumber, generatedAt),
          customerId: customer.id,
          meterId: meter.id,
          tariffRateId: activeTariffId,
          billingPeriodStart,
          billingPeriodEnd,
          openingReadingId: openingReading.id,
          closingReadingId: closingReading.id,
          tariff1Usage,
          tariff2Usage,
          ...(segResult.tariff3Usage !== undefined ? { tariff3Usage, tariff3Cost } : {}),
          ...(segResult.tariff4Usage !== undefined ? { tariff4Usage, tariff4Cost } : {}),
          tariff1Cost,
          tariff2Cost,
          standingCharge,
          subtotal,
          vat,
          total,
          status: "draft",
          generatedAt: generatedAt.toISOString(),
          // Attach segments when more than one (single-segment uses legacy flat fields)
          ...(segments.length > 1 ? { segments } : {}),
        };

        await finalizeBill(bill, customer, tariff, meter, meterReadingsForBilling, openingReading, closingReading, data, todayStr);
        ok++;
      } catch (err) {
        console.error(`[scheduler]   error for ${customer.name}/${meter.name}:`, err);
      }
    }
  }

  // Update global lastAutoBillingAt for info only
  updateData((fresh) => { fresh.schedulerSettings.lastAutoBillingAt = todayStr; });
  console.log(`[scheduler] Auto-billing done: ${ok} bill(s) generated`);
}

/** Shared helper: generate PDF, persist bill, mark readings billed, and optionally email. */
async function finalizeBill(
  bill: Bill,
  customer: Customer,
  tariff: TariffRate | undefined,
  meter: Meter,
  _meterReadings: MeterReading[],
  openingReading: MeterReading,
  closingReading: MeterReading,
  data: AppData,
  todayStr: string,
) {
  // Claim the bill ID and save it before the PDF/email work, so neither can lose it.
  updateData((fresh) => {
    bill.id = generateBillId(customer.accountNumber, meter.serialNumber, new Date(bill.generatedAt), fresh.bills.map(b => b.id));
    fresh.bills.push(bill);
    fresh.meterReadings = fresh.meterReadings.map(r => {
      if (r.meterId !== meter.id) return r;
      if (!readingDateWithin(r.readingDate, openingReading.readingDate, closingReading.readingDate)) return r;
      return { ...r, billedInBillId: bill.id };
    });
    const custIdx = fresh.customers.findIndex(c => c.id === customer.id);
    if (custIdx >= 0) {
      fresh.customers[custIdx] = { ...fresh.customers[custIdx], lastAutoBilledAt: todayStr };
    }
  });

  if (tariff) {
    try {
      const pdfBytes = await generateBillPDF(
        bill, customer, tariff, data.branding, openingReading, closingReading, meter,
      );
      const storagePath = data.schedulerSettings.pdfStoragePath;
      if (storagePath) {
        bill.pdfFilePath = saveBillPDFToFile(bill.id, pdfBytes, storagePath);
      } else {
        bill.pdfBase64 = Buffer.from(pdfBytes).toString("base64");
      }
      updateData((fresh) => {
        const idx = fresh.bills.findIndex(b => b.id === bill.id);
        if (idx >= 0) fresh.bills[idx] = bill;
      });
    } catch (err) {
      console.error(`[scheduler]   PDF error for ${customer.name}/${meter.name}:`, err);
    }
  }

  // Send email (after saving — a hang or failure here won't lose the bill)
  const hasPdf = bill.pdfBase64 || bill.pdfFilePath;
  if (data.schedulerSettings.autoBillingSendEmail && customer.email && hasPdf) {
    const pdfBytes = bill.pdfFilePath
      ? (await import("fs")).readFileSync(bill.pdfFilePath)
      : Buffer.from(bill.pdfBase64!, "base64");
    const emailResult = await sendBillEmail(
      bill, customer, data.branding, data.emailSettings, pdfBytes, meter,
    );
    updateData((billUpdate) => {
      const billIdx = billUpdate.bills.findIndex(b => b.id === bill.id);
      if (billIdx < 0) return;
      billUpdate.bills[billIdx] = emailResult.success
        ? { ...billUpdate.bills[billIdx], status: "sent", sentAt: new Date().toISOString() }
        : { ...billUpdate.bills[billIdx], emailError: emailResult.error ?? "Unknown email error" };
    });
    if (emailResult.success) {
      console.log(`[scheduler]   ✓ ${customer.name}/${meter.name}: £${bill.total.toFixed(2)} — emailed`);
    } else {
      console.warn(`[scheduler]   ✓ ${customer.name}/${meter.name}: £${bill.total.toFixed(2)} — email failed: ${emailResult.error}`);
      await sendBillEmailFailureNotification(customer, bill, emailResult.error ?? "Unknown", data.emailSettings, data.branding);
    }
  } else {
    console.log(`[scheduler]   ✓ ${customer.name}/${meter.name}: £${bill.total.toFixed(2)} — saved as draft`);
  }
}

function runAutoArchive() {
  const threeMonthsAgo = new Date();
  threeMonthsAgo.setMonth(threeMonthsAgo.getMonth() - 3);
  const cutoff = threeMonthsAgo.getTime();

  const count = updateData((data) => {
    let archived = 0;
    data.meterReadings = data.meterReadings.map((r) => {
      if (!r.archived && r.billedInBillId && readingTime(r.readingDate) < cutoff) {
        archived++;
        return { ...r, archived: true };
      }
      return r;
    });
    return archived;
  });

  if (count > 0) {
    console.log(`[scheduler] Auto-archived ${count} billed reading(s) older than 3 months`);
  }
}

function runDailyBackup() {
  try {
    const file = backupDataFile();
    if (file) console.log(`[scheduler] Daily backup saved to ${file}`);
  } catch (err) {
    console.error("[scheduler] Daily backup failed:", err);
  }
}

async function tick() {
  try {
    runDailyBackup();
    await runAutoReadings();
    await runTimeSync();
    await runNightRateSync();
    await runAutoBilling();
    runAutoArchive();
  } catch (err) {
    console.error("[scheduler] Unexpected error:", err);
  }
}

// Chained timer instead of setInterval: a slow tick delays the next one rather than
// running concurrently with it.
async function loop() {
  await tick();
  setTimeout(loop, CHECK_INTERVAL_MS);
}

console.log("[scheduler] Started. Checking every minute.");
void loop();
