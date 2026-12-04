import { NextResponse } from "next/server";
import { updateData } from "@/lib/db";

export async function POST() {
  updateData((data) => { data.meterReadingFailures = []; });
  return NextResponse.json({ success: true });
}
