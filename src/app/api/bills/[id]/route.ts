import { NextRequest, NextResponse } from "next/server";
import { readData, updateData, unlinkDeletedBills, saveBillPDFToFile } from "@/lib/db";
import { generateBillPDF } from "@/lib/pdf-generator";
import { sendBillEmail } from "@/lib/email";
import fs from "fs";

export async function GET(_: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const data = readData();
  const bill = data.bills.find((b) => b.id === id);
  if (!bill) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json(bill);
}

export async function DELETE(_: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const pdfFilePath = updateData((data) => {
    const bill = data.bills.find((b) => b.id === id);
    unlinkDeletedBills(data, new Set([id]));
    data.bills = data.bills.filter((b) => b.id !== id);
    return bill?.pdfFilePath;
  });

  if (pdfFilePath && fs.existsSync(pdfFilePath)) {
    try { fs.unlinkSync(pdfFilePath); } catch { /* ignore */ }
  }
  return NextResponse.json({ success: true });
}

/** Applies `changes` to the saved bill under the data lock, so writes made while a PDF or
 *  email was being produced are kept. Undefined values remove the field. */
function updateBill(id: string, changes: Partial<Bill>): Bill | undefined {
  return updateData((data) => {
    const idx = data.bills.findIndex((b) => b.id === id);
    if (idx === -1) return undefined;
    const bill: Bill = { ...data.bills[idx], ...changes };
    for (const [key, value] of Object.entries(changes)) {
      if (value === undefined) delete bill[key as keyof Bill];
    }
    data.bills[idx] = bill;
    return bill;
  });
}

// PATCH /api/bills/[id] – update status or regenerate PDF
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = await req.json() as { action?: string; status?: string };
  const data = readData();
  const idx = data.bills.findIndex((b) => b.id === id);
  if (idx === -1) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const bill = data.bills[idx];

  if (body.action === "send" || body.action === "resend") {
    // Send email with PDF
    const customer = data.customers.find((c) => c.id === bill.customerId);
    if (!customer) return NextResponse.json({ error: "Customer not found" }, { status: 404 });

    const meter = bill.meterId ? data.meters.find(m => m.id === bill.meterId) : undefined;

    let pdfBytes: Uint8Array;
    if (bill.pdfFilePath && fs.existsSync(bill.pdfFilePath)) {
      pdfBytes = fs.readFileSync(bill.pdfFilePath);
    } else if (bill.pdfBase64) {
      pdfBytes = Buffer.from(bill.pdfBase64, "base64");
    } else {
      const tariff = data.tariffRates.find((t) => t.id === bill.tariffRateId);
      const openingReading = data.meterReadings.find((r) => r.id === bill.openingReadingId);
      const closingReading = data.meterReadings.find((r) => r.id === bill.closingReadingId);
      if (!tariff || !openingReading || !closingReading) {
        return NextResponse.json({ error: "Missing data for PDF generation" }, { status: 400 });
      }
      pdfBytes = await generateBillPDF(bill, customer, tariff, data.branding, openingReading, closingReading, meter);
    }

    const result = await sendBillEmail(bill, customer, data.branding, data.emailSettings, pdfBytes, meter);
    if (!result.success) {
      return NextResponse.json({ error: result.error }, { status: 500 });
    }

    const sent = updateBill(id, {
      ...(body.action === "send" && { status: "sent" as const }),
      sentAt: new Date().toISOString(),
    });
    return NextResponse.json({ success: true, bill: sent ?? bill });
  }

  if (body.action === "regenerate-pdf") {
    const tariff = data.tariffRates.find((t) => t.id === bill.tariffRateId);
    const customer = data.customers.find((c) => c.id === bill.customerId);
    const openingReading = data.meterReadings.find((r) => r.id === bill.openingReadingId);
    const closingReading = data.meterReadings.find((r) => r.id === bill.closingReadingId);
    if (!tariff || !customer || !openingReading || !closingReading) {
      return NextResponse.json({ error: "Missing data" }, { status: 400 });
    }
    const meter = bill.meterId ? data.meters.find(m => m.id === bill.meterId) : undefined;
    const pdfBytes = await generateBillPDF(bill, customer, tariff, data.branding, openingReading, closingReading, meter);
    const storagePath = data.schedulerSettings.pdfStoragePath;
    if (storagePath) {
      updateBill(id, { pdfFilePath: saveBillPDFToFile(bill.id, pdfBytes, storagePath), pdfBase64: undefined });
    } else {
      updateBill(id, { pdfBase64: Buffer.from(pdfBytes).toString("base64"), pdfFilePath: undefined });
    }
    return NextResponse.json({ success: true });
  }

  if (body.status) {
    const updated = updateBill(id, { status: body.status as Bill["status"] });
    if (!updated) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json(updated);
  }

  return NextResponse.json({ error: "No action specified" }, { status: 400 });
}

// Keep TS happy with Bill type import
import type { Bill } from "@/lib/types";
