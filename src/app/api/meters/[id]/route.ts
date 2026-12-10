import { NextRequest, NextResponse } from "next/server";
import { readData, updateData } from "@/lib/db";
import { normalizeMeterInput, recordOffsetChange, registerKey, offsetKey, TARIFF_NUMBERS } from "@/lib/meter-offsets";

export async function GET(_: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const data = readData();
  const meter = data.meters.find((m) => m.id === id);
  if (!meter) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json(meter);
}

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = await req.json();
  const error = normalizeMeterInput(body);
  if (error) return NextResponse.json({ error }, { status: 400 });
  const meter = updateData((data) => {
    const idx = data.meters.findIndex((m) => m.id === id);
    if (idx === -1) return undefined;
    const updated = { ...data.meters[idx], ...body, id };
    for (const n of TARIFF_NUMBERS) {
      if (updated[registerKey(n)] === null) delete updated[registerKey(n)];
      if (updated[offsetKey(n)] === null) delete updated[offsetKey(n)];
    }
    // null or empty string means unassign
    if (body.customerId === null || body.customerId === "") {
      delete updated.customerId;
    }
    data.meters[idx] = recordOffsetChange(data.meters[idx], updated);
    return data.meters[idx];
  });
  if (!meter) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json(meter);
}

export async function DELETE(_: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const hasReadings = updateData((data) => {
    if (data.meterReadings.some((r) => r.meterId === id)) return true;
    data.meters = data.meters.filter((m) => m.id !== id);
    return false;
  });
  if (hasReadings) {
    return NextResponse.json(
      { error: "Cannot delete meter: readings exist for it. Delete the readings first." },
      { status: 409 }
    );
  }
  return NextResponse.json({ success: true });
}
