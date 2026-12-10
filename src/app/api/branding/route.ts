import { NextRequest, NextResponse } from "next/server";
import { readData, updateData } from "@/lib/db";
import type { BrandingSettings } from "@/lib/types";

export async function GET() {
  const data = readData();
  return NextResponse.json(data.branding);
}

export async function PUT(req: NextRequest) {
  const body = await req.json() as Partial<BrandingSettings>;
  const branding = updateData((data) => {
    data.branding = { ...data.branding, ...body };
    return data.branding;
  });
  return NextResponse.json(branding);
}
