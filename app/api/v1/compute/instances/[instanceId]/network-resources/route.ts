import { NextResponse } from "next/server";
import { v1Error, withV1Auth } from "@/lib/api/v1-middleware";
import { v1ExtractInstanceId } from "@/lib/api/v1-compute-helpers";
import { manageNetworks } from "@/lib/services/compute/providers/linode/network-handler";

const handle = withV1Auth("compute:network-resources", async (req, auth, context) => {
  const { id, error } = await v1ExtractInstanceId(context);
  if (error) return error;
  const result = await manageNetworks(req, id, auth.userId);
  const json = await result.json();
  if (result.ok) return NextResponse.json(json, { status: result.status, headers: { "Cache-Control": "private, no-store" } });
  const code = result.status === 400 ? "VALIDATION_ERROR" : result.status === 404 ? "NOT_FOUND"
    : result.status === 409 ? "CONFLICT" : "NETWORK_UNAVAILABLE";
  return v1Error(code, result.status, json.message);
});
export { handle as GET, handle as POST };
