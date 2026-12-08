import { NextRequest, NextResponse } from "next/server";
import { readData, updateData } from "@/lib/db";
import type { Customer } from "@/lib/types";

export async function GET(_: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const data = readData();
  const customer = data.customers.find((c) => c.id === id);
  if (!customer) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json(customer);
}

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = await req.json() as Partial<Customer>;
  const customer = updateData((data) => {
    const idx = data.customers.findIndex((c) => c.id === id);
    if (idx === -1) return undefined;
    data.customers[idx] = { ...data.customers[idx], ...body };
    return data.customers[idx];
  });
  if (!customer) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json(customer);
}

export async function DELETE(_: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  updateData((data) => { data.customers = data.customers.filter((c) => c.id !== id); });
  return NextResponse.json({ success: true });
}
