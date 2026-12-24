import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/supabase/auth";
import { createServiceClient } from "@/lib/supabase/server";
import { submitPower, withAdminVmLease } from "@admin/lib/compute-mutations";
import {
  proxmoxAuth,
  postForm,
  getVMStatus,
  waitTask,
  getDispatcher,
  type ProxmoxHost,
} from "@/lib/proxmox-utils";
import { AuditLogService } from "@/lib/audit";

export const dynamic = "force-dynamic";

const ACTIONS = ["start", "stop", "reboot"] as const;
type PowerAction = (typeof ACTIONS)[number];

/**
 * Admin power control for any customer's VM, both providers. Same provider
 * branches as the user-facing /api/services/compute/vms/power route, with
 * the ownership check replaced by the admin gate + an audit entry.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const admin = await requireAdmin();
  if (!admin.ok) {
    return NextResponse.json(
      { error: "Unauthorized - Admin access required" },
      { status: 403 },
    );
  }

  const { id } = await params;
  const serverId = Number(id);
  const body = (await request.json().catch(() => ({}))) as { action?: string };
  const action = String(body.action || "").toLowerCase() as PowerAction;

  if (!Number.isSafeInteger(serverId) || serverId <= 0 || !ACTIONS.includes(action)) {
    return NextResponse.json(
      { error: "Provide a valid server id and action (start|stop|reboot)" },
      { status: 400 },
    );
  }

  const supabase = await createServiceClient();
  return withAdminVmLease(supabase, serverId, "power", async (defer) => {
    const { data: server, error: serverErr } = await supabase
      .from("servers")
      .select("id, name, vmid, node, location, provider, linode_id, status, owner_email, owner_id")
      .eq("id", serverId)
      .maybeSingle();

    if (serverErr) {
      console.error("[Admin Power] lookup failed:", serverErr.message);
      return NextResponse.json({ error: "Server lookup failed" }, { status: 500 });
    }
    if (!server) {
      return NextResponse.json({ error: "Server not found" }, { status: 404 });
    }

    const expected = request.headers.get("x-vm-target");
    if (expected && expected !== encodeURIComponent(JSON.stringify([serverId, server.name, server.owner_id, server.status]))) {
      return NextResponse.json({ error: "Server details changed. Refresh before sending a command." }, { status: 409 });
    }
    if (server.status !== (action === "start" ? "stopped" : "running")) {
      return NextResponse.json({ error: "The server is not in the required power state." }, { status: 409 });
    }
    const audit = async (ok: boolean, detail?: string) => {
      try {
        await AuditLogService.create({
          user_id: admin.userId || "",
          user_email: admin.email,
          user_role: "admin",
          action: "update",
          service_type: "compute",
          service_id: String(serverId),
          service_name: server.name || `server ${serverId}`,
          metadata: {
            operation: `admin.server.power.${action}`,
            provider: server.provider,
            owner_email: server.owner_email,
            ok,
            detail,
          },
          user_agent: request.headers.get("user-agent") || undefined,
        });
      } catch {
        // audit must never fail the action
      }
    };

    if (server.provider === "linode") {
      const result = await submitPower(supabase, {
        id: serverId, linode_id: server.linode_id, status: server.status,
      }, action, defer);
      if (!result.ok) {
        await audit(false, result.message);
        return NextResponse.json({ error: result.message }, { status: result.httpStatus });
      }
      await audit(true, result.pending ? "submitted" : "confirmed");
      return NextResponse.json({ ...result, action }, { status: result.pending ? 202 : 200 });
    }

    // Proxmox branch
    const vmid = server.vmid as number | null;
    const node = server.node as string | null;
    const hostId = server.location as string | null;
    if (!vmid || !node || !hostId) {
      return NextResponse.json(
        { error: "Server row is missing vmid/node/host — cannot send power action" },
        { status: 500 },
      );
    }

    const { data: host, error: hostErr } = await supabase
      .from("proxmox_hosts")
      .select(
        "id, name, host_url, allow_insecure_tls, token_id, token_secret, username, password, node, storage, bridge, gateway_ip, dns_primary, dns_secondary",
      )
      .eq("id", hostId)
      .maybeSingle();

    if (hostErr || !host) {
      return NextResponse.json(
        { error: "Proxmox host unavailable" },
        { status: hostErr ? 500 : 404 },
      );
    }

    const cfg = host as unknown as ProxmoxHost;
    const dispatcher = getDispatcher(!!cfg.allow_insecure_tls);

    try {
      const auth = await proxmoxAuth(cfg, dispatcher);
      const verb =
        action === "start" ? "start" : action === "stop" ? "shutdown" : "reboot";
      const taskId = await postForm(
        cfg,
        `/api2/json/nodes/${encodeURIComponent(node)}/qemu/${vmid}/status/${verb}`,
        {},
        auth,
        dispatcher,
      );

      defer(async () => {
        try {
          if (typeof taskId !== "string") throw new Error("Missing task reference");
          await waitTask(cfg, taskId, auth, dispatcher, 120_000);
          const observed = await getVMStatus(cfg, vmid, auth, dispatcher);
          const target = action === "stop" ? "stopped" : "running";
          if (observed.status !== target) throw new Error("Target state unconfirmed");
          const write = await supabase.from("servers").update({ status: target })
            .eq("id", serverId).eq("vmid", vmid).eq("status", server.status).select("id").single();
          if (write.error || !write.data) throw new Error("Unable to save observed status");
          await audit(true, "confirmed");
        } catch {
          await audit(false, "Power state unconfirmed. Refresh status before retrying.");
        }
      });
      await audit(true, "submitted");
      return NextResponse.json({ ok: true, action, pending: true, status: server.status }, { status: 202 });
    } catch {
      const message = "Unable to confirm power action. Check server status before retrying.";
      console.error("[Admin Power] Proxmox action failed:", message);
      await audit(false, message);
      return NextResponse.json(
        { error: message },
        { status: 502 },
      );
    }
  });
}
