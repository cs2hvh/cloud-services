import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { authorizeInternalCron } from "@/lib/api/internal-cron-auth";
import { createWorkerClient } from "@/lib/supabase/server";
import { checkVmAlerts } from "@/lib/services/compute/alerts";
import { reconcileMobility } from "@/lib/services/compute/providers/linode/mobility";
import { reconcileStorageVolumes } from "@/lib/services/compute/providers/linode/storage-reconcile";
import { redis } from "@/lib/redis";

export const dynamic = "force-dynamic";
const key = "lock:compute:operations";

export async function POST(req: NextRequest) {
  if (!authorizeInternalCron(req)) return Response.json({ok:false}, {status:403});
  const token = randomUUID();
  try {
    if (!await redis.set(key, token, { nx:true, ex:240 })) {
      return Response.json({ok:true, skipped:true});
    }
  } catch {
    return Response.json({ok:false, error:"Scheduler lock unavailable"}, {status:503});
  }
  try {
    const db = await createWorkerClient();
    const [monitoring, operations, storage, recovery] = await Promise.allSettled([
      checkVmAlerts(db), reconcileMobility(db), reconcileStorageVolumes(),
      Promise.resolve().then(() => db.rpc("recover_compute_holds")),
    ]);
    const alerts = monitoring.status === "fulfilled" ? monitoring.value : null;
    const mobility = operations.status === "fulfilled" ? operations.value : null;
    const volumes = storage.status === "fulfilled" ? storage.value : null;
    const count = recovery.status === "fulfilled" && !recovery.value.error ? recovery.value.data : null;
    const holds = Number.isSafeInteger(count) && count >= 0
      ? { recovered: count, failed: false } : { recovered: null, failed: true };
    const ok = !!(!holds.failed && holds.recovered === 0 && alerts && mobility && volumes && !alerts.failed && !mobility.review &&
      !mobility.failed && !volumes.review && !volumes.errors);
    return Response.json({ok, alerts, mobility, volumes, holds}, { status: ok ? 200 : 503 });
  } finally {
    await redis.eval("if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('del',KEYS[1]) else return 0 end",
      [key], [token]).catch(() => console.warn("[vm] Scheduler lease will expire"));
  }
}
