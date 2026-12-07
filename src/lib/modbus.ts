// Modbus TCP meter reading and time-sync service
// Works with energy meters that expose 2 tariff registers via Modbus TCP

import type { ModbusRegisterType, ModbusDataType } from "./types";

export interface ModbusReadResult {
  success: boolean;
  tariff1Kwh?: number;
  tariff2Kwh?: number;
  tariff3Kwh?: number;
  tariff4Kwh?: number;
  error?: string;
}

// Register map – common for many DIN-rail energy meters (e.g. Eastron SDM630, Carlo Gavazzi EM24)
// Tariff 1 (Import T1) = holding register 0x0156 (342)
// Tariff 2 (Import T2) = holding register 0x0158 (344)
// Override via METER_T1_REGISTER and METER_T2_REGISTER env vars if needed.
const T1_REG = parseInt(process.env.METER_T1_REGISTER ?? "342", 10);
const T2_REG = parseInt(process.env.METER_T2_REGISTER ?? "344", 10);

// How many 16-bit registers each data type occupies
const REGISTER_COUNT: Record<ModbusDataType, number> = {
  int16:   1,
  uint16:  1,
  float32: 2,
  int32:   2,
  uint32:  2,
  float64: 4,
};

function parseRegisters(data: number[], dataType: ModbusDataType): number {
  const buf = Buffer.alloc(8); // max 4 registers = 8 bytes
  for (let i = 0; i < data.length; i++) {
    buf.writeUInt16BE(data[i], i * 2);
  }
  switch (dataType) {
    case "float32": return buf.readFloatBE(0);
    case "float64": return buf.readDoubleBE(0);
    case "int16":   return buf.readInt16BE(0);
    case "uint16":  return buf.readUInt16BE(0);
    case "int32":   return buf.readInt32BE(0);
    case "uint32":  return buf.readUInt32BE(0);
  }
}

export async function readMeterTCP(
  ip: string,
  port: number,
  unitId: number,
  timeoutMs = 5000,
  t1Register?: number,
  t2Register?: number,
  registerType: ModbusRegisterType = "holding",
  dataType: ModbusDataType = "float32",
  t3Register?: number,
  t4Register?: number,
  registerUnit: "Wh" | "kWh" = "Wh",
): Promise<ModbusReadResult> {
  const divisor = registerUnit === "kWh" ? 1 : 1000;
  const t1 = t1Register ?? T1_REG;
  const t2 = t2Register ?? T2_REG;
  const count = REGISTER_COUNT[dataType];

  // Dynamic import to avoid issues on the edge runtime
  const ModbusRTU = (await import("modbus-serial")).default;
  const client = new ModbusRTU();

  try {
    client.setTimeout(timeoutMs);

    await client.connectTCP(ip, { port });
    client.setID(unitId);

    const readFn = registerType === "input"
      ? client.readInputRegisters.bind(client)
      : client.readHoldingRegisters.bind(client);

    const t1Data = await readFn(t1, count);
    const tariff1Kwh = parseRegisters(t1Data.data, dataType) / divisor;

    const t2Data = await readFn(t2, count);
    const tariff2Kwh = parseRegisters(t2Data.data, dataType) / divisor;

    let tariff3Kwh: number | undefined;
    if (t3Register !== undefined) {
      const t3Data = await readFn(t3Register, count);
      tariff3Kwh = Math.round(parseRegisters(t3Data.data, dataType) / divisor * 100) / 100;
    }

    let tariff4Kwh: number | undefined;
    if (t4Register !== undefined) {
      const t4Data = await readFn(t4Register, count);
      tariff4Kwh = Math.round(parseRegisters(t4Data.data, dataType) / divisor * 100) / 100;
    }

    return {
      success: true,
      tariff1Kwh: Math.round(tariff1Kwh * 100) / 100,
      tariff2Kwh: Math.round(tariff2Kwh * 100) / 100,
      ...(tariff3Kwh !== undefined && { tariff3Kwh }),
      ...(tariff4Kwh !== undefined && { tariff4Kwh }),
    };
  } catch (err: unknown) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Unknown Modbus error",
    };
  } finally {
    // Always release the socket — a read failure used to leak the connection.
    try {
      // close() never calls back after a refused connection, so don't wait on it forever.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1000);
        client.close(() => { clearTimeout(timer); resolve(); });
      });
    } catch {
      // already closed
    }
  }
}

export interface ModbusWriteResult {
  success: boolean;
  error?: string;
}

/**
 * Writes the current hour (0-23) and minute (0-59) to the specified Modbus holding registers.
 * Uses FC06 (write single register) for each register.
 */
export async function writeTimeTCP(
  ip: string,
  port: number,
  unitId: number,
  hourRegister?: number,
  minuteRegister?: number,
  timeoutMs = 5000,
): Promise<ModbusWriteResult> {
  if (!hourRegister && !minuteRegister) {
    return { success: false, error: "No hour or minute register specified" };
  }

  try {
    const ModbusRTU = (await import("modbus-serial")).default;
    const client = new ModbusRTU();
    client.setTimeout(timeoutMs);

    await client.connectTCP(ip, { port });
    client.setID(unitId);

    const now = new Date();
    const hour = now.getHours();
    const minute = now.getMinutes();

    if (hourRegister !== undefined) {
      await client.writeRegister(hourRegister, hour);
    }
    if (minuteRegister !== undefined) {
      await client.writeRegister(minuteRegister, minute);
    }

    await client.close(() => {});
    return { success: true };
  } catch (err: unknown) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Unknown Modbus error",
    };
  }
}

/**
 * Writes night rate start/end hour and minute values to the specified Modbus holding registers.
 * Uses FC06 (write single register) for each register.
 */
export async function writeNightRateTCP(
  ip: string,
  port: number,
  unitId: number,
  startHour?: number,
  startMinute?: number,
  endHour?: number,
  endMinute?: number,
  startHourRegister?: number,
  startMinuteRegister?: number,
  endHourRegister?: number,
  endMinuteRegister?: number,
  timeoutMs = 5000,
): Promise<ModbusWriteResult> {
  if (!startHourRegister && !startMinuteRegister && !endHourRegister && !endMinuteRegister) {
    return { success: false, error: "No night rate registers specified" };
  }

  try {
    const ModbusRTU = (await import("modbus-serial")).default;
    const client = new ModbusRTU();
    client.setTimeout(timeoutMs);

    await client.connectTCP(ip, { port });
    client.setID(unitId);

    if (startHourRegister !== undefined && startHour !== undefined) {
      await client.writeRegister(startHourRegister, startHour);
    }
    if (startMinuteRegister !== undefined && startMinute !== undefined) {
      await client.writeRegister(startMinuteRegister, startMinute);
    }
    if (endHourRegister !== undefined && endHour !== undefined) {
      await client.writeRegister(endHourRegister, endHour);
    }
    if (endMinuteRegister !== undefined && endMinute !== undefined) {
      await client.writeRegister(endMinuteRegister, endMinute);
    }

    await client.close(() => {});
    return { success: true };
  } catch (err: unknown) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Unknown Modbus error",
    };
  }
}
