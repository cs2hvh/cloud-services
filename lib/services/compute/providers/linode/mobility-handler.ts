import { after, NextResponse } from "next/server";
import { createWorkerClient } from "@/lib/supabase/server";
import { VmLockError } from "@/lib/services/compute/mutation-lock";
import { MobilityError, mobilityRequest } from "./mobility-eligibility";
import { previewMobility, reconcileMobility, submitMobility } from "./mobility";

export async function mobilityHandler(req: Request, owner: string, serverId: number) {
  const fail = (status: number, code: string, message: string) =>
    NextResponse.json({ error: code, message }, { status });
  const reply = (data: unknown, status = 200) =>
    NextResponse.json({ data }, { status, headers: { "Cache-Control": "private, no-store" } });
  if (!Number.isSafeInteger(serverId) || serverId < 1) return fail(400, "INVALID_ID", "Invalid server ID.");
  try {
    const db = await createWorkerClient();
    if (req.method === "GET") return reply(await previewMobility(db, serverId, owner));
    const parsed = mobilityRequest.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return fail(400, "VALIDATION_ERROR", "Check the operation, destination, request ID, rate and confirmation.");
    }
    const operation = await submitMobility(db, serverId, owner, parsed.data);
    if (operation.state === "failed" || operation.state === "completed") return reply(operation);
    after(async () => {
      try {
        await new Promise(resolve => setTimeout(resolve, 5000));
        await reconcileMobility(db, 3);
      } catch {
        // The independent scheduler also checks persisted outstanding requests.
        console.warn("[mobility] Follow-up check deferred", operation.id);
      }
    });
    return reply(operation, 202);
  } catch (error) {
    if (error instanceof MobilityError || error instanceof VmLockError) {
      return fail(error.status, "MOBILITY_UNAVAILABLE", error.message);
    }
    return fail(502, "CHECK_FAILED", "Unable to verify the operation. Check recent activity before retrying.");
  }
}
