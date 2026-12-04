import { NextRequest, NextResponse } from "next/server";
import { readData, writeData, generateId } from "@/lib/db";
import type { Meter } from "@/lib/types";
import { normalizeMeterInput, recordOffsetChange, registerKey, offsetKey, TARIFF_NUMBERS } from "@/lib/meter-offsets";

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const customerId = searchParams.get("customerId");
  const unassigned = searchParams.get("unassigned");
  const data = readData();
  let meters = data.meters;
  if (unassigned === "true") {
    meters = meters.filter((m) => !m.customerId);
  } else if (customerId) {
    meters = meters.filter((m) => m.customerId === customerId);
  }
  return NextResponse.json(meters);
}

export async function POST(req: NextRequest) {
  const body = await req.json() as Record<string, unknown>;
  const error = normalizeMeterInput(body);
  if (error) return NextResponse.json({ error }, { status: 400 });
  for (const n of TARIFF_NUMBERS) {
    if (body[registerKey(n)] === null) delete body[registerKey(n)];
    if (body[offsetKey(n)] === null) delete body[offsetKey(n)];
  }
  const data = readData();
  const meter = recordOffsetChange(undefined, { ...(body as Omit<Meter, "id">), id: generateId() });
  data.meters.push(meter);
  writeData(data);
  return NextResponse.json(meter, { status: 201 });
}
