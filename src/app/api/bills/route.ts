import { NextRequest, NextResponse } from "next/server";
import { readData, writeData, generateBillId, saveBillPDFToFile, calculateSegmentedBill, getActiveTariffId } from "@/lib/db";
import { generateBillPDF } from "@/lib/pdf-generator";
import type { Bill } from "@/lib/types";

interface GenerateBillRequest {
  customerId: string;
  meterId?: string;
  tariffRateId: string;
  billingPeriodStart: string;
  billingPeriodEnd: string;
  openingReadingId: string;
  closingReadingId: string;
}

// DELETE /api/bills — bulk delete by IDs
export async function DELETE(req: NextRequest) {
  const body = await req.json() as { ids: string[] };
  const { ids } = body;
  if (!Array.isArray(ids) || ids.length === 0) {
    return NextResponse.json({ error: "ids array required" }, { status: 400 });
  }
  const data = readData();
  const idSet = new Set(ids);

  // Delete PDF files from disk for any bills that have them
  for (const bill of data.bills) {
    if (!idSet.has(bill.id)) continue;
    if (bill.pdfFilePath) {
      try {
        const fs = await import("fs");
        if (fs.existsSync(bill.pdfFilePath)) fs.unlinkSync(bill.pdfFilePath);
      } catch { /* ignore */ }
    }
  }

  // Clear billedInBillId from readings referencing any of these bills
  data.meterReadings = data.meterReadings.map((r) => {
    if (!r.billedInBillId || !idSet.has(r.billedInBillId)) return r;
    const { billedInBillId: _, ...rest } = r;
    return rest;
  });

  data.bills = data.bills.filter(b => !idSet.has(b.id));
  writeData(data);
  return NextResponse.json({ success: true, deleted: ids.length });
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const customerId = searchParams.get("customerId");
  const data = readData();
  const bills = customerId
    ? data.bills.filter((b) => b.customerId === customerId)
    : data.bills;
  return NextResponse.json(bills.sort((a, b) => b.generatedAt.localeCompare(a.generatedAt)));
}

export async function POST(req: NextRequest) {
  const body = await req.json() as GenerateBillRequest;
  const data = readData();

  const customer = data.customers.find((c) => c.id === body.customerId);
  if (!customer) return NextResponse.json({ error: "Customer not found" }, { status: 404 });

  const openingReading = data.meterReadings.find((r) => r.id === body.openingReadingId);
  if (!openingReading) return NextResponse.json({ error: "Opening reading not found" }, { status: 404 });

  const closingReading = data.meterReadings.find((r) => r.id === body.closingReadingId);
  if (!closingReading) return NextResponse.json({ error: "Closing reading not found" }, { status: 404 });

  // Use segmented billing to handle tariff changes within the billing period
  const segResult = calculateSegmentedBill(
    body.customerId, body.meterId,
    body.billingPeriodStart, body.billingPeriodEnd,
    openingReading, closingReading, data,
  );
  if ("error" in segResult) {
    return NextResponse.json({ error: segResult.error }, { status: 400 });
  }

  const { segments, tariff1Usage, tariff2Usage, tariff3Usage, tariff4Usage,
          tariff1Cost, tariff2Cost, tariff3Cost, tariff4Cost,
          standingCharge, subtotal, vat, total } = segResult;

  // calculateSegmentedBill guarantees at least one segment when no error
  const tariff = segments[0]!.tariffRateId ? data.tariffRates.find((t) => t.id === segments[0]!.tariffRateId) : undefined;
  if (!tariff) return NextResponse.json({ error: "No tariff plan found for this period" }, { status: 400 });

  const meter = body.meterId ? data.meters.find(m => m.id === body.meterId) : undefined;
  const generatedAt = new Date();

  const bill: Bill = {
    id: generateBillId(customer.accountNumber, meter?.serialNumber, generatedAt),
    customerId: body.customerId,
    ...(body.meterId && { meterId: body.meterId }),
    tariffRateId: segments[0]!.tariffRateId || body.tariffRateId,
    billingPeriodStart: body.billingPeriodStart,
    billingPeriodEnd: body.billingPeriodEnd,
    openingReadingId: body.openingReadingId,
    closingReadingId: body.closingReadingId,
    tariff1Usage, tariff2Usage,
    ...((tariff?.tariff3Enabled || segResult.tariff3Usage) ? { tariff3Usage, tariff3Cost } : {}),
    ...((tariff?.tariff4Enabled || segResult.tariff4Usage) ? { tariff4Usage, tariff4Cost } : {}),
    tariff1Cost, tariff2Cost,
    standingCharge,
    subtotal,
    vat,
    total,
    status: "draft",
    generatedAt: generatedAt.toISOString(),
    ...(segments.length > 1 ? { segments } : {}),
  };

  // Generate PDF
  try {
    const pdfBytes = await generateBillPDF(bill, customer, tariff, data.branding, openingReading, closingReading, meter);
    const storagePath = data.schedulerSettings.pdfStoragePath;
    if (storagePath) {
      bill.pdfFilePath = saveBillPDFToFile(bill.id, pdfBytes, storagePath);
    } else {
      bill.pdfBase64 = Buffer.from(pdfBytes).toString("base64");
    }
  } catch (err) {
    console.error("PDF generation failed:", err);
  }

  data.bills.push(bill);

  // Mark ALL readings for this meter (or customer) within the billing period as billed
  const openingDate = openingReading.readingDate;
  const closingDate = closingReading.readingDate;
  data.meterReadings = data.meterReadings.map((r) => {
    const sameScope = body.meterId ? r.meterId === body.meterId : r.customerId === body.customerId;
    if (!sameScope) return r;
    if (r.readingDate < openingDate || r.readingDate > closingDate) return r;
    return { ...r, billedInBillId: bill.id };
  });

  writeData(data);

  return NextResponse.json(bill, { status: 201 });
}
