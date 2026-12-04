import { NextRequest, NextResponse } from "next/server";
import { writeTimeTCP } from "@/lib/modbus";

export async function POST(req: NextRequest) {
  const { ip, port, unitId, hourRegister, minuteRegister } = await req.json() as {
    ip: string;
    port: number;
    unitId: number;
    hourRegister?: number;
    minuteRegister?: number;
  };

  if (!ip) {
    return NextResponse.json({ error: "IP address required" }, { status: 400 });
  }

  const result = await writeTimeTCP(ip, port ?? 502, unitId ?? 1, hourRegister, minuteRegister);
  return NextResponse.json(result);
}