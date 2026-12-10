import { NextRequest, NextResponse } from "next/server";
import { readData, updateData, generateBillId, getActiveTariffId, saveBillPDFToFile, calculateSegmentedBill, firstDayAlreadyCharged } from "@/lib/db";
import { generateBillPDF } from "@/lib/pdf-generator";
import type { Bill } from "@/lib/types";
import { compareReadingDates, readingDateWithin, serverDate } from "@/lib/reading-dates";

export async function POST(_: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const data = readData();

  const customer = data.customers.find((c) => c.id === id);
  if (!customer) return NextResponse.json({ error: "Customer not found" }, { status: 404 });

  const customerMeters = data.meters.filter((m) => m.customerId === id);
  if (customerMeters.length === 0) {
    return NextResponse.json({ error: "No meters configured for this customer" }, { status: 400 });
  }

  const results: { meter: string; billId?: string; error?: string }[] = [];

  for (const meter of customerMeters) {
    const meterReadings = data.meterReadings
      .filter((r) => r.meterId === meter.id)
      .sort((a, b) => compareReadingDates(a.readingDate, b.readingDate));

    if (meterReadings.length === 0) {
      results.push({ meter: meter.name, error: "No readings available" });
      continue;
    }

    const latestBill = data.bills
      .filter((b) => b.customerId === id && b.meterId === meter.id)
      .sort((a, b) => b.billingPeriodEnd.localeCompare(a.billingPeriodEnd) || b.generatedAt.localeCompare(a.generatedAt))[0];

    const openingReading = latestBill
      ? (data.meterReadings.find((r) => r.id === latestBill.closingReadingId) ?? meterReadings[0])
      : meterReadings[0];

    const closingReading = meterReadings[meterReadings.length - 1];

    const today = serverDate();
    let billingPeriodStart: string;
    let billingPeriodEnd: string;

    if (openingReading.id === closingReading.id) {
      // No new reading — bill for standing charge up to today
      billingPeriodStart = latestBill?.billingPeriodEnd ?? openingReading.readingDate.substring(0, 10);
      billingPeriodEnd = today;
      if (billingPeriodStart >= billingPeriodEnd) {
        results.push({ meter: meter.name, error: "No new reading and billing period is 0 days" });
        continue;
      }
    } else {
      billingPeriodStart = openingReading.readingDate.substring(0, 10);
      billingPeriodEnd = closingReading.readingDate.substring(0, 10);
    }

    let billTariff: import("@/lib/types").TariffRate | undefined;
    let newBill: Bill | null = null;

    if (openingReading.id === closingReading.id) {
      // Standing charge only
      const activeTariffId = getActiveTariffId(id, billingPeriodStart, data);
      const tariff = activeTariffId ? data.tariffRates.find((t) => t.id === activeTariffId) : undefined;
      if (!tariff) {
        results.push({ meter: meter.name, error: "No tariff plan assigned" });
        continue;
      }
      billTariff = tariff;
      const billingDays = Math.ceil(
        (new Date(billingPeriodEnd).getTime() - new Date(billingPeriodStart).getTime()) / (1000 * 60 * 60 * 24),
      ) - (firstDayAlreadyCharged(data, openingReading.id, billingPeriodStart) ? 1 : 0);
      if (billingDays <= 0) {
        results.push({ meter: meter.name, error: "No new reading and billing period is 0 days" });
        continue;
      }
      const standingCharge = billingDays * tariff.standingChargePerDay;
      const subtotal = standingCharge;
      const vat = subtotal * (tariff.vatRate / 100);
      const total = subtotal + vat;
      const generatedAt = new Date();
      newBill = {
        id: generateBillId(customer.accountNumber, meter.serialNumber, generatedAt),
        customerId: id, meterId: meter.id, tariffRateId: tariff.id,
        billingPeriodStart, billingPeriodEnd,
        openingReadingId: openingReading.id, closingReadingId: closingReading.id,
        tariff1Usage: 0, tariff2Usage: 0, tariff1Cost: 0, tariff2Cost: 0,
        standingCharge, subtotal, vat, total, status: "draft",
        generatedAt: generatedAt.toISOString(),
      };
    } else {
      const segResult = calculateSegmentedBill(id, meter.id, billingPeriodStart, billingPeriodEnd, openingReading, closingReading, data);
      if ("error" in segResult) {
        results.push({ meter: meter.name, error: segResult.error });
        continue;
      }
      const { segments, tariff1Usage, tariff2Usage, tariff3Usage, tariff4Usage,
              tariff1Cost, tariff2Cost, tariff3Cost, tariff4Cost,
              standingCharge, subtotal, vat, total } = segResult;
      const activeTariffId = segments[0]?.tariffRateId ?? "";
      const tariff = activeTariffId ? data.tariffRates.find((t) => t.id === activeTariffId) : undefined;
      billTariff = tariff;
      const generatedAt = new Date();
      newBill = {
        id: generateBillId(customer.accountNumber, meter.serialNumber, generatedAt),
        customerId: id, meterId: meter.id, tariffRateId: activeTariffId,
        billingPeriodStart, billingPeriodEnd,
        openingReadingId: openingReading.id, closingReadingId: closingReading.id,
        tariff1Usage, tariff2Usage,
        ...(segResult.tariff3Usage !== undefined ? { tariff3Usage, tariff3Cost } : {}),
        ...(segResult.tariff4Usage !== undefined ? { tariff4Usage, tariff4Cost } : {}),
        tariff1Cost, tariff2Cost,
        standingCharge, subtotal, vat, total, status: "draft",
        generatedAt: generatedAt.toISOString(),
        ...(segments.length > 1 ? { segments } : {}),
      };
    }

    if (!newBill || !billTariff) continue;
    const tariff = billTariff;
    const bill = newBill;

    // Claim the bill ID and record it before the PDF work, so a PDF failure cannot lose the bill.
    updateData((fresh) => {
      bill.id = generateBillId(customer.accountNumber, meter.serialNumber, new Date(bill.generatedAt), fresh.bills.map(b => b.id));
      fresh.bills.push(bill);
      fresh.meterReadings = fresh.meterReadings.map((r) => {
        if (r.meterId !== meter.id) return r;
        if (!readingDateWithin(r.readingDate, openingReading.readingDate, closingReading.readingDate)) return r;
        return { ...r, billedInBillId: bill.id };
      });
      const custIdx = fresh.customers.findIndex((c) => c.id === id);
      if (custIdx >= 0) {
        fresh.customers[custIdx] = {
          ...fresh.customers[custIdx],
          lastAutoBilledAt: serverDate(),
        };
      }
    });

    // Generate PDF
    try {
      const pdfBytes = await generateBillPDF(bill, customer, tariff, data.branding, openingReading, closingReading, meter);
      const storagePath = data.schedulerSettings.pdfStoragePath;
      if (storagePath) {
        bill.pdfFilePath = saveBillPDFToFile(bill.id, pdfBytes, storagePath);
      } else {
        bill.pdfBase64 = Buffer.from(pdfBytes).toString("base64");
      }
      updateData((fresh) => {
        const idx = fresh.bills.findIndex((b) => b.id === bill.id);
        if (idx >= 0) fresh.bills[idx] = bill;
      });
    } catch (err) {
      console.error(`bill-now PDF error for ${meter.name}:`, err);
      results.push({ meter: meter.name, billId: bill.id, error: "Bill saved but PDF generation failed" });
      continue;
    }

    results.push({ meter: meter.name, billId: bill.id });
  }

  const generated = results.filter((r) => r.billId).length;
  const failed = results.filter((r) => r.error).length;

  return NextResponse.json({ results, generated, failed });
}
