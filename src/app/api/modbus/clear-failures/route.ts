import { NextResponse } from "next/server";
import { readData, writeData } from "@/lib/db";

export async function POST() {
  const data = readData();
  data.meterReadingFailures = [];
  writeData(data);
  return NextResponse.json({ success: true });
}