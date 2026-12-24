import { withV1Auth, v1Error, v1Ok } from "@/lib/api/v1-middleware";
import { createWorkerClient } from "@/lib/supabase/server";
import { BackupSourceError, ownedBackupCandidates, ownedRestorePoints } from "@/lib/services/compute/providers/linode/backup-source";

export const GET = withV1Auth("compute:backup-sources", async (req, auth) => {
  const raw = req.nextUrl.searchParams.get("server_id");
  if (raw !== null && (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1)) {
    return v1Error("INVALID_ID", 400, "Invalid source server.");
  }
  const db = await createWorkerClient();
  try {
    const data = raw === null
      ? { servers: await ownedBackupCandidates(db, auth.userId) }
      : await ownedRestorePoints(db, auth.userId, Number(raw));
    const response = v1Ok({ data });
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  } catch (e) {
    if (e instanceof BackupSourceError) return v1Error("SOURCE_UNAVAILABLE", e.status, e.message);
    return v1Error("UPSTREAM_ERROR", 502, "Unable to load restore points.");
  }
});
