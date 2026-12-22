import { NextResponse } from "next/server";
import { createWorkerClient } from "@/lib/supabase/server";
import { AuditLogService } from "@/lib/audit";
import { withVmLease } from "@/lib/services/compute/with-vm-lease";
import { VmLockError } from "@/lib/services/compute/mutation-lock";
import { getSettings, updateSettings, settingsChange, getTransfer, getInstanceActivity, getNetworkPolicies, UnavailableChange } from "./management";

export async function manageVM(req: Request, userId: string, serverId: number) {
  const fail = (status: number, error: string, message: string) => NextResponse.json({ error, message }, { status });
  const reply = (data: unknown) => NextResponse.json({ data }, { headers: { "Cache-Control": "private, no-store" } });
  if (!Number.isSafeInteger(serverId) || serverId < 1) return fail(400, "INVALID_ID", "Invalid server ID.");
  const db = await createWorkerClient();
  const { data: server, error } = await db.from("servers").select("provider, linode_id, created_at, status")
    .eq("id", serverId).eq("owner_id", userId).maybeSingle();
  if (error) return fail(500, "INTERNAL_ERROR", "Unable to verify the server.");
  if (!server) return fail(404, "NOT_FOUND", "Server not found.");
  const id = Number(server.linode_id);
  if (server.provider !== "linode" || !Number.isSafeInteger(id) || id <= 0) {
    return fail(422, "NOT_SUPPORTED", "These controls are unavailable for this server.");
  }

  try {
    if (req.method === "GET") {
      const query = new URL(req.url).searchParams;
      switch (query.get("view") ?? "settings") {
        case "activity": return reply(await getInstanceActivity(id, server.created_at));
        case "firewalls": return reply(await getNetworkPolicies(id));
        case "settings": return reply(await getSettings(id));
        case "transfer": {
          const month = query.get("month") ?? "";
          const created = new Date(server.created_at).toISOString().slice(0, 7);
          if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month < created || month > new Date().toISOString().slice(0, 7)) {
            return fail(400, "INVALID_MONTH", "Select a month within the server's lifetime.");
          }
          return reply(await getTransfer(id, month));
        }
        default: return fail(400, "INVALID_VIEW", "Unknown view.");
      }
    }

    if (!["running", "stopped"].includes(server.status)) return fail(409, "NOT_READY", "Wait for the server to become ready.");
    const parsed = settingsChange.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return fail(400, "VALIDATION_ERROR", "Check the fields and try again.");
    const data = await withVmLease(serverId, parsed.data.action, () => updateSettings(id, parsed.data), 180);
    await AuditLogService.create({
      user_id: userId, user_role: "user", action: "update", service_type: "compute",
      service_id: String(serverId), metadata: { operation: "compute." + parsed.data.action },
    }).catch(() => console.warn("[compute] Could not record settings audit"));
    return reply(data);
  } catch (err) {
    if (err instanceof VmLockError) return fail(err.status, "BUSY", err.message);
    if (err instanceof UnavailableChange) return fail(409, "CONFLICT", err.message);
    if ((err as {code?: string})?.code === "INVALID") {
      return fail(422, "NOT_SUPPORTED", "This change or selection is not available for this server.");
    }
    return fail(502, "UPSTREAM_ERROR", "Could not confirm the server response. Refresh to check its current state.");
  }
}
