import { NextResponse } from "next/server";
import { withAuth } from "@/lib/auth-server";
import { BACKUP_DIR, DAILY_BACKUPS_KEPT, backupDataFile, listBackups } from "@/lib/db";

export const GET = withAuth(async () =>
  NextResponse.json({ folder: BACKUP_DIR, kept: DAILY_BACKUPS_KEPT, backups: listBackups() }),
);

/** Backs up now, replacing today's daily copy. */
export const POST = withAuth(async () => {
  const file = backupDataFile(new Date(), true);
  return NextResponse.json({ file, folder: BACKUP_DIR, kept: DAILY_BACKUPS_KEPT, backups: listBackups() });
});
