import { NextResponse } from "next/server";
import { withAuth } from "@/lib/auth-server";
import { exportData } from "@/lib/db";

export const GET = withAuth(async () => {
  const date = new Date().toISOString().substring(0, 10);
  return new NextResponse(JSON.stringify(exportData(), null, 2), {
    headers: {
      "Content-Type": "application/json",
      "Content-Disposition": `attachment; filename="energy-billing-export-${date}.json"`,
    },
  });
});
