import { NextResponse } from "next/server";
import { v1Error } from "@/lib/api/v1-middleware";

/** Project the same tenant-scoped data for API credentials and the browser. */
export async function networkResponse(response: Response) {
  const body = await response.json().catch(() => null);
  if (response.ok && body?.data != null) return NextResponse.json({ data: body.data }, {
    status: response.status, headers: { "Cache-Control": "private, no-store" },
  });
  const status = response.ok ? 502 : response.status;
  const code = status === 404 ? "NOT_FOUND" : status === 409 ? "CONFLICT" : status === 429 ? "RATE_LIMIT_EXCEEDED"
    : status === 403 ? "FORBIDDEN" : status >= 500 ? "NETWORK_UNAVAILABLE" : "VALIDATION_ERROR";
  const message = body?.message ?? body?.error;
  return v1Error(code, status, typeof message === "string" ? message : "Unable to verify this network operation.");
}
