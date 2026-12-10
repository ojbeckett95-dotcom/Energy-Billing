import { NextResponse } from "next/server";
import { withAuth } from "@/lib/auth-server";
import { importData } from "@/lib/db";

export const POST = withAuth(async (req: Request) => {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return NextResponse.json({ error: "The file is not valid JSON" }, { status: 400 });
  }
  try {
    return NextResponse.json(importData(raw));
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Import failed" }, { status: 400 });
  }
});
