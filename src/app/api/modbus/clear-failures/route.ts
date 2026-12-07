import { NextResponse } from "next/server";
import { withAuth } from "@/lib/auth-server";
import { updateData } from "@/lib/db";

export const POST = withAuth(async () => {
  updateData((data) => { data.meterReadingFailures = []; });
  return NextResponse.json({ success: true });
});
