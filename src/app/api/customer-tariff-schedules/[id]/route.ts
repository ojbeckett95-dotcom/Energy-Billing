import { NextRequest, NextResponse } from "next/server";
import { updateData } from "@/lib/db";

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  updateData((data) => {
    data.customerTariffSchedules = data.customerTariffSchedules.filter(s => s.id !== id);
  });
  return NextResponse.json({ ok: true });
}

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = await req.json();
  const schedule = updateData((data) => {
    const idx = data.customerTariffSchedules.findIndex(s => s.id === id);
    if (idx === -1) return undefined;
    data.customerTariffSchedules[idx] = { ...data.customerTariffSchedules[idx], ...body };
    return data.customerTariffSchedules[idx];
  });
  if (!schedule) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json(schedule);
}
