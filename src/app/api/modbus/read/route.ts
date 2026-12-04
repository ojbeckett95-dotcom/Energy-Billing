import { NextRequest, NextResponse } from "next/server";
import { readMeterTCP } from "@/lib/modbus";
import { readData } from "@/lib/db";
import { applyMeterOffsets, hasOffsets } from "@/lib/meter-offsets";
import type { ModbusDataType, ModbusRegisterType } from "@/lib/types";

// Returns raw register values. When meterId is given, the meter's saved Modbus
// config is used and `adjusted` contains the values with its offsets applied.
export async function POST(req: NextRequest) {
  const body = await req.json() as { meterId?: string; ip?: string; port?: number; unitId?: number; t1Register?: number; t2Register?: number; t3Register?: number; t4Register?: number; registerType?: ModbusRegisterType; dataType?: ModbusDataType };

  if (body.meterId) {
    const meter = readData().meters.find((m) => m.id === body.meterId);
    if (!meter) return NextResponse.json({ error: "Meter not found" }, { status: 404 });
    if (!meter.meterIp) return NextResponse.json({ error: "Meter has no IP address configured" }, { status: 400 });
    const result = await readMeterTCP(
      meter.meterIp, meter.meterPort || 502, meter.meterUnitId || 1, 5000,
      meter.meterT1Register, meter.meterT2Register, meter.registerType, meter.dataType,
      meter.meterT3Register, meter.meterT4Register,
    );
    if (result.success && result.tariff1Kwh !== undefined && result.tariff2Kwh !== undefined && hasOffsets(meter)) {
      const adjusted = applyMeterOffsets({
        tariff1Kwh: result.tariff1Kwh,
        tariff2Kwh: result.tariff2Kwh,
        ...(result.tariff3Kwh !== undefined && { tariff3Kwh: result.tariff3Kwh }),
        ...(result.tariff4Kwh !== undefined && { tariff4Kwh: result.tariff4Kwh }),
      }, meter);
      return NextResponse.json({ ...result, adjusted });
    }
    return NextResponse.json(result);
  }

  const { ip, port, unitId, t1Register, t2Register, t3Register, t4Register, registerType, dataType } = body;
  if (!ip) {
    return NextResponse.json({ error: "IP address required" }, { status: 400 });
  }

  const result = await readMeterTCP(ip, port ?? 502, unitId ?? 1, 5000, t1Register, t2Register, registerType, dataType, t3Register, t4Register);
  return NextResponse.json(result);
}
