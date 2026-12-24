import { withV1Auth, v1Error, v1Ok } from "@/lib/api/v1-middleware";
import { v1ExtractInstanceId, v1LoadOwnedInstance } from "@/lib/api/v1-compute-helpers";
import { createWorkerClient } from "@/lib/supabase/server";
import { storageRequest } from "@/lib/services/compute/providers/linode/storage-service";

const errors: Record<number, string> = {
  400: "VALIDATION_ERROR", 404: "NOT_FOUND", 409: "CONFLICT", 422: "NOT_SUPPORTED",
  502: "UPSTREAM_ERROR", 503: "SERVICE_UNAVAILABLE",
};

function storageHandler(write: boolean) {
  return withV1Auth(write ? "compute:storage:change" : "compute:storage:read", async (req, auth, context) => {
    const { id, error: invalid } = await v1ExtractInstanceId(context);
    if (invalid) return invalid;
    if (!id || !Number.isSafeInteger(id) || id < 1) return v1Error("INVALID_ID", 400, "Invalid instance ID.");
    const db = await createWorkerClient();
    const { server, error } = await v1LoadOwnedInstance(db, id, auth.userId, write ? "modify" : "access");
    if (error) return error;
    const result = await storageRequest(server, id, auth.userId, write ? req : undefined, req.nextUrl.searchParams);
    if (!result.ok) return v1Error(errors[result.status] ?? "INTERNAL_ERROR", result.status, result.message);
    const response = v1Ok({ data: result.data }, result.status);
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  });
}

export const GET = storageHandler(false);
export const POST = storageHandler(true);
