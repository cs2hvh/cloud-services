import { withV1Auth, v1Error, v1Ok } from "@/lib/api/v1-middleware";
import { v1ExtractInstanceId, v1LoadOwnedInstance } from "@/lib/api/v1-compute-helpers";
import { createWorkerClient } from "@/lib/supabase/server";
import { metricsHistory } from "@/lib/services/compute/providers/linode/metrics-history";

export const GET = withV1Auth("compute:metrics-history", async (req, auth, context) => {
  const { id, error: invalid } = await v1ExtractInstanceId(context);
  if (invalid) return invalid;
  if (!id || !Number.isSafeInteger(id) || id < 1) return v1Error("INVALID_ID", 400, "Invalid instance ID.");
  const db = await createWorkerClient();
  const { server, error } = await v1LoadOwnedInstance(db, id, auth.userId, "access");
  if (error) return error;

  const result = await metricsHistory(server, req.nextUrl.searchParams);
  if (!result.ok) return v1Error(result.code, result.status, result.message);
  const response = v1Ok({ data: result.data });
  response.headers.set("Cache-Control", "private, no-store");
  return response;
});
