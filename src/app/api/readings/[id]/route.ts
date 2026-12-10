import { NextRequest, NextResponse } from "next/server";
import { updateData } from "@/lib/db";
import { toServerReadingDate } from "@/lib/reading-dates";
import type { AppData, MeterReading } from "@/lib/types";

function isLinkedToBill(reading: MeterReading, data: AppData): boolean {
  return !!reading.billedInBillId
    && reading.billedInBillId !== "unlinked"
    && reading.billedInBillId !== "manual"
    && data.bills.some(b => b.id === reading.billedInBillId);
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = await req.json() as { readingDate?: string; tariff1Kwh?: number; tariff2Kwh?: number; tariff3Kwh?: number; tariff4Kwh?: number; readMethod?: string; notes?: string };
  const readingDate = body.readingDate === undefined ? undefined : toServerReadingDate(body.readingDate);
  if (body.readingDate !== undefined && readingDate === undefined) {
    return NextResponse.json({ error: "readingDate: expected an ISO date" }, { status: 400 });
  }
  const result = updateData((data): { status: number; error: string } | MeterReading => {
    const idx = data.meterReadings.findIndex((r) => r.id === id);
    if (idx === -1) return { status: 404, error: "Not found" };
    const reading = data.meterReadings[idx];
    if (isLinkedToBill(reading, data)) {
      return { status: 409, error: "Cannot edit a reading that is linked to a bill. Delete the bill first." };
    }
    data.meterReadings[idx] = {
      ...reading,
      ...(readingDate !== undefined && { readingDate }),
      ...(body.tariff1Kwh !== undefined && { tariff1Kwh: body.tariff1Kwh }),
      ...(body.tariff2Kwh !== undefined && { tariff2Kwh: body.tariff2Kwh }),
      ...(body.tariff3Kwh !== undefined && { tariff3Kwh: body.tariff3Kwh }),
      ...(body.tariff4Kwh !== undefined && { tariff4Kwh: body.tariff4Kwh }),
      ...(body.readMethod !== undefined && { readMethod: body.readMethod as "manual" | "modbus" }),
      ...(body.notes !== undefined && { notes: body.notes }),
    };
    return data.meterReadings[idx];
  });
  if ("error" in result) return NextResponse.json({ error: result.error }, { status: result.status });
  return NextResponse.json(result);
}

export async function DELETE(_: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const error = updateData((data): { status: number; error: string } | null => {
    const reading = data.meterReadings.find((r) => r.id === id);
    if (!reading) return { status: 404, error: "Not found" };
    if (isLinkedToBill(reading, data)) {
      return { status: 409, error: "Reading is linked to a bill — delete the bill first." };
    }
    data.meterReadings = data.meterReadings.filter((r) => r.id !== id);
    return null;
  });
  if (error) return NextResponse.json({ error: error.error }, { status: error.status });
  return NextResponse.json({ success: true });
}
