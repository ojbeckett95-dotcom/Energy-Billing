import { NextRequest, NextResponse } from "next/server";
import { withAuth } from "@/lib/auth-server";
import { writeTimeTCP } from "@/lib/modbus";

// Auth is required because the target host is caller-supplied.
export const POST = withAuth(async (req: NextRequest) => {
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
});
