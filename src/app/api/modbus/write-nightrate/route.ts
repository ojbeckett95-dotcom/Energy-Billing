import { NextRequest, NextResponse } from "next/server";
import { writeNightRateTCP } from "@/lib/modbus";

export async function POST(req: NextRequest) {
  const { ip, port, unitId, startHour, startMinute, endHour, endMinute, startHourRegister, startMinuteRegister, endHourRegister, endMinuteRegister } = await req.json() as {
    ip: string;
    port: number;
    unitId: number;
    startHour?: number;
    startMinute?: number;
    endHour?: number;
    endMinute?: number;
    startHourRegister?: number;
    startMinuteRegister?: number;
    endHourRegister?: number;
    endMinuteRegister?: number;
  };

  if (!ip) {
    return NextResponse.json({ error: "IP address required" }, { status: 400 });
  }

  const result = await writeNightRateTCP(ip, port ?? 502, unitId ?? 1, startHour, startMinute, endHour, endMinute, startHourRegister, startMinuteRegister, endHourRegister, endMinuteRegister);
  return NextResponse.json(result);
}