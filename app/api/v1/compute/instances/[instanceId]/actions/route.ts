// POST /api/v1/compute/instances/{instanceId}/actions — power management
//   { action: "boot" | "reboot" | "shutdown" }
import { withV1Auth, v1Error, v1Ok } from "@/lib/api/v1-middleware";
import { v1TransformValidationError } from "@/lib/api/v1-helpers";
import { v1ExtractInstanceId, v1LoadOwnedInstance } from "@/lib/api/v1-compute-helpers";
import { createWorkerClient } from "@/lib/supabase/server";
import { linodePower } from "@/lib/services/compute/providers/linode/power";
import { computeActionSchema } from "@/lib/validation/compute";

/** v1 wire action → provider power op. */
const ACTION_MAP = {
  boot: "start",
  reboot: "reboot",
  shutdown: "stop",
} as const;

export const POST = withV1Auth("compute:action", async (req, auth, context) => {
  const { id: instanceId, error: idError } = await v1ExtractInstanceId(context);
  if (idError) return idError;

  let parsedBody: unknown;
  try {
    parsedBody = await req.json();
  } catch {
    return v1Error("VALIDATION_ERROR", 400, "Invalid request body");
  }
  const body = parsedBody && typeof parsedBody === "object" ? parsedBody : {};

  const validation = computeActionSchema.safeParse(body);
  if (!validation.success) {
    return v1TransformValidationError(validation.error);
  }

  const supabase = await createWorkerClient();
  const { server, error } = await v1LoadOwnedInstance(supabase, instanceId!, auth.userId, "modify");
  if (error) return error;

  if (server!.provider !== "linode") {
    return v1Error("NOT_SUPPORTED", 400, "Power actions are not supported for this server");
  }
  if (!server!.linode_id) {
    return v1Error("INVALID_STATE", 422, "Instance is still provisioning");
  }

  const action = validation.data.action;
  const result = await linodePower(
    supabase,
    { id: instanceId!, linode_id: server.linode_id as number, status: String(server.status) },
    ACTION_MAP[action]
  );
  if (!result.ok) return v1Error(result.code, result.httpStatus, result.message);
  return v1Ok(
    { data: { id: instanceId, action, status: result.status, pending: result.pending } },
    result.pending ? 202 : 200
  );
});
