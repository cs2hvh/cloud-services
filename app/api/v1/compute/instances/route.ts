// GET  /api/v1/compute/instances — list all compute instances owned by authenticated user
// POST /api/v1/compute/instances — create a new compute instance (Linode-backed)
import { NextResponse } from "next/server";

import { withV1Auth, v1Error, v1Ok } from "@/lib/api/v1-middleware";
import { v1TransformValidationError } from "@/lib/api/v1-helpers";
import {
  COMPUTE_INSTANCE_COLUMNS,
  serializeComputeInstance,
} from "@/lib/api/v1-compute-helpers";
import { resolveAuthEmail } from "@/lib/api-auth";
import { createWorkerClient } from "@/lib/supabase/server";
import { handleLinodeCreate } from "@/lib/services/compute/providers/linode/create";
import { ACTIVE_VM_STATUSES, MAX_VMS_PER_USER, createComputeInstanceSchema } from "@/lib/validation/compute";
import { checkIdempotency, getIdempotencyKey } from "@/lib/idempotency";

export const GET = withV1Auth("compute:list", async (_req, auth) => {
  const supabase = await createWorkerClient();
  const { data, error } = await supabase
    .from("servers")
    .select(COMPUTE_INSTANCE_COLUMNS)
    .eq("owner_id", auth.userId)
    .order("created_at", { ascending: false });

  if (error) {
    console.error("[v1/compute:list] query failed:", error.message);
    return v1Error("INTERNAL_ERROR", 500, "Failed to fetch compute instances");
  }

  const instances = (data ?? []).map((row) =>
    serializeComputeInstance(row as Record<string, unknown>)
  );

  return v1Ok({
    data: instances,
    meta: {
      total: instances.length,
    },
  });
});

export const POST = withV1Auth("compute:create", async (req, auth) => {
  let parsedBody: unknown;
  try {
    parsedBody = await req.json();
  } catch {
    return v1Error("VALIDATION_ERROR", 400, "Invalid request body");
  }
  const body = parsedBody && typeof parsedBody === "object" ? parsedBody : {};

  const validation = createComputeInstanceSchema.safeParse(body);
  if (!validation.success) {
    return v1TransformValidationError(validation.error);
  }

  // Replays return the original accepted deployment even if it filled the last slot.
  const key = getIdempotencyKey(req.headers);
  const request = key ? await checkIdempotency(`vm-create:${auth.userId}:${key}`) : null;
  if (request?.status === "completed") return NextResponse.json(request.data);
  if (request?.status === "in-progress" || (request && !(await request.reserve()))) {
    return v1Error("IN_PROGRESS", 409, "This deployment is already in progress.");
  }
  let accepted = false;
  try {
    const supabase = await createWorkerClient();
    const { count, error } = await supabase.from("servers").select("id", { count: "exact", head: true })
      .eq("owner_id", auth.userId).in("status", ACTIVE_VM_STATUSES);
    if (error || count == null) {
      return v1Error("UNAVAILABLE", 503, "Unable to verify server capacity. Try again shortly.");
    }
    if (count >= MAX_VMS_PER_USER) {
      return v1Error("QUOTA_EXCEEDED", 429, `You have reached the maximum of ${MAX_VMS_PER_USER} active servers.`);
    }
    const email = await resolveAuthEmail(auth);
    const response = await handleLinodeCreate({
      user: { id: auth.userId, email: email ?? null },
      body: validation.data,
      supabase,
      idempComplete: request?.complete ?? null,
      requestKey: key,
    });
    accepted = response.ok;
    return response as NextResponse;
  } finally {
    if (!accepted && request) await request.abort().catch(() => {});
  }
});
