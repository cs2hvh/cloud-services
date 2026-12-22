import { withV1Auth, v1Error, v1Ok } from "@/lib/api/v1-middleware";
import { v1ExtractInstanceId, v1LoadOwnedInstance } from "@/lib/api/v1-compute-helpers";
import { createWorkerClient } from "@/lib/supabase/server";
import { readInstanceNetwork } from "@/lib/services/compute/providers/linode/network";

export const GET = withV1Auth("compute:network", async (_req, auth, context) => {
  const { id, error: invalid } = await v1ExtractInstanceId(context);
  if (invalid) return invalid;
  const db = await createWorkerClient();
  const { server, error } = await v1LoadOwnedInstance(db, id!, auth.userId, "access");
  if (error) return error;
  if (server.provider !== "linode" || !server.linode_id) {
    return v1Error("NOT_SUPPORTED", 422, "Network details are unavailable for this instance.");
  }
  const data = await readInstanceNetwork(Number(server.linode_id));
  if (data.addresses === null && data.transfer_used_bytes === null) {
    return v1Error("UPSTREAM_ERROR", 502, "Network data is temporarily unavailable.");
  }
  const response = v1Ok({ data });
  response.headers.set("Cache-Control", "private, no-store");
  return response;
});
