import { createWorkerClient } from "@/lib/supabase/server";
import {
  proxmoxAuth,
  getDispatcher,
  deleteVM,
  postForm,
  removeHostRoute,
  type ProxmoxHost,
} from "@/lib/proxmox-utils";
import { releaseOnDemandVmac } from "@/lib/proxmox/on-demand-vmac";
import { closeActiveBilling } from "@/config/billing-flow";
import { BillingCredits } from "@/lib/billing/credits";

export interface DestroyServerResult {
  success: boolean;
  alreadyGone?: boolean;
  cleanupPending?: boolean;
  message?: string;
}

/**
 * Tear down a virtual server end-to-end and settle its billing. Shared by the
 * user-initiated DELETE route and the billing grace-expiry path so both behave
 * identically.
 *
 *   1. Stop + delete the Proxmox VM
 *   2. Release its host route / on-demand vMAC (so the IP can be reused)
 *   3. Record the termination cutoff and close the compute meters.
 *   4. Remove the DB row
 *
 * Auth is the caller's responsibility (the API route checks ownership; the
 * grace path is system-driven). Best-effort upstream: a Proxmox failure is
 * logged but billing-close + DB cleanup still proceed (so a stuck Proxmox host
 * can't leave a phantom meter billing forever).
 *
 * Step 4 is conditional on step 3. A failed billing close used to be logged and
 * swallowed, and the row deleted regardless — which is precisely how a phantom
 * meter DOES get left billing forever, just from the other direction.
 */
export async function destroyServer(serverId: number): Promise<DestroyServerResult> {
  const supabase = await createWorkerClient();
  const { data: server, error } = await supabase
    .from("servers")
    .select("id, vmid, node, ip, location, owner_id, status, billing_service_id, billing_end, provider, linode_id")
    .eq("id", serverId)
    .maybeSingle();

  if (error) return { success: false, message: error.message };
  if (!server) return { success: true, alreadyGone: true, message: "Server already deleted" };

  const provider = (server.provider as string | null) ?? "proxmox";

  const alreadyMarked = !!server.billing_end && (server.status === "destroyed" || server.status === "error");
  if (provider === "linode" && !alreadyMarked) {
    // Linode teardown: delete the instance (404-tolerant — already gone is
    // success). Billing close + row cleanup below are provider-agnostic.
    const linodeId = server.linode_id as number | null;
    if (!linodeId) return { success: false, message: "Missing provider reference. Reconcile this VM first." };
    try {
      const { deleteLinodeInstance } = await import(
        "@/lib/services/compute/providers/linode/lifecycle"
      );
      await deleteLinodeInstance(linodeId);
    } catch {
      console.error("[destroyServer] VM deletion unconfirmed", serverId);
      return { success: false, message: "Unable to confirm deletion. Inventory and billing were retained." };
    }
  }

  const vmid = server.vmid as number | undefined;
  const node = server.node as string | undefined;
  const hostId = server.location as string | undefined;

  if (!alreadyMarked && provider === "proxmox" && vmid && vmid > 0 && node && hostId) {
    const { data: host } = await supabase
      .from("proxmox_hosts")
      .select(
        "id, name, host_url, allow_insecure_tls, token_id, token_secret, username, password, node, storage, bridge, gateway_ip, dns_primary, dns_secondary, network_mode, provider"
      )
      .eq("id", hostId)
      .maybeSingle();

    if (host) {
      const cfg = host as unknown as ProxmoxHost;
      const dispatcher = getDispatcher(!!cfg.allow_insecure_tls);
      try {
        const auth = await proxmoxAuth(cfg, dispatcher);

        if (server.status === "running") {
          try {
            await postForm(
              cfg,
              `/api2/json/nodes/${encodeURIComponent(node)}/qemu/${vmid}/status/stop`,
              {},
              auth,
              dispatcher
            );
            await new Promise((r) => setTimeout(r, 3000));
          } catch {}
        }

        await deleteVM(cfg, vmid, auth, dispatcher);

        if (server.ip) {
          const routeModes = new Set([
            "legacy_public_gateway",
            "ovh_hg_scale_routed",
            "ovh_advance_gen3_routed",
          ]);
          if (
            routeModes.has(
              String((cfg as { network_mode?: string | null }).network_mode || "legacy_public_gateway")
            )
          ) {
            await removeHostRoute(cfg, server.ip, cfg.bridge || "vmbr0");
          }
        }

        if (
          server.ip &&
          (cfg as { network_mode?: string | null }).network_mode === "ovh_failover_vmac"
        ) {
          try {
            await releaseOnDemandVmac({
              supabase,
              host: {
                id: cfg.id,
                host_url: cfg.host_url,
                provider: (cfg as { provider?: string | null }).provider,
              },
              ip: server.ip,
            });
          } catch (e) {
            console.warn(
              `[destroyServer] vMAC release failed for ${server.ip}: ${e instanceof Error ? e.message : e}`
            );
          }
        }
      } catch (e) {
        console.error(
          "[destroyServer] Proxmox cleanup failed:",
          e instanceof Error ? e.message : e
        );
        // Continue with billing close + DB cleanup even if Proxmox failed.
      }
    }
  }

  // Mark the server nonbillable before closing the meters. Keep the original
  // cutoff if a retry is only finishing a previous teardown.
  let marked = alreadyMarked;
  if (!marked) {
    try {
      const end = new Date().toISOString();
      const mark = (status: "destroyed" | "error") => supabase.from("servers")
        .update({ status, billing_end: end }).eq("id", serverId).select("id").maybeSingle();
      let saved = await mark("destroyed");
      if (saved.error?.code === "23514" && saved.error.message.includes("servers_status_check")) {
        // Original installations allow error but have no destroyed status.
        saved = await mark("error");
      }
      if (saved.error || !saved.data) throw new Error("Missing termination marker");
      marked = true;
    } catch {
      console.error("[destroyServer] Unable to persist billing cutoff", serverId);
    }
  }

  // The v2 billing path closes by service ID even if the owner was removed.
  let billingSettled = !server.billing_service_id;
  if (server.billing_service_id) {
    try {
      await closeActiveBilling({
        userId: server.owner_id ?? "unknown",
        serviceId: server.billing_service_id,
        serviceType: "compute",
        closeActive: () => BillingCredits.closeActiveCompute({ serviceId: server.billing_service_id }),
      });
      billingSettled = true;
    } catch {
      console.error("[destroyServer] Meter cleanup pending", serverId);
    }
  }

  if (!marked && !billingSettled) {
    return {
      success: false, cleanupPending: true,
      message: "Provider deletion completed but billing could not be stopped. Review this server immediately.",
    };
  }
  if (!marked || !billingSettled) {
    return {
      success: true, cleanupPending: true,
      message: "Server deleted. Billing records require cleanup. The server reference was retained.",
    };
  }

  const { error: deleteErr } = await supabase.from("servers").delete().eq("id", serverId);
  if (deleteErr) return {
    success: true, cleanupPending: true,
    message: "Server deleted. The closed record still needs cleanup.",
  };
  return { success: true };
}
