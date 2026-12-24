import { withV1Auth, v1Error, v1Ok } from "@/lib/api/v1-middleware";
import { v1ExtractInstanceId, v1LoadOwnedInstance } from "@/lib/api/v1-compute-helpers";
import { createWorkerClient } from "@/lib/supabase/server";
import { readInterfaces } from "@/lib/services/compute/providers/linode/interfaces";

export const GET = withV1Auth("compute:interfaces", async (_req, auth, context) => {
  const { id, error: invalid } = await v1ExtractInstanceId(context);
  if (invalid) return invalid;
  const db = await createWorkerClient();
  const { server, error } = await v1LoadOwnedInstance(db, id, auth.userId, "access");
  if (error) return error;
  const instance = Number(server.linode_id);
  if (server.provider !== "linode" || !Number.isSafeInteger(instance) || instance < 1) {
    return v1Error("NOT_SUPPORTED", 422, "Interface details are unavailable for this instance.");
  }
  try {
    const data = await readInterfaces(instance, auth.userId, String(server.created_at));
    const response = v1Ok({ data });
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  } catch {
    return v1Error("UPSTREAM_ERROR", 502, "Could not retrieve network interfaces.");
  }
});
