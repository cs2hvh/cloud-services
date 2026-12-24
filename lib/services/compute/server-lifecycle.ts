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
import { customerDestroy } from "./deletion-protection";
import { acquireVmMutation, VmLockError } from "./mutation-lock";
import type { SupabaseClient } from "@supabase/supabase-js";

export interface DestroyServerResult {
  success: boolean;
  alreadyGone?: boolean;
  providerFailed?: boolean;
  providerUncertain?: boolean;
  guardError?: "DELETE_PROTECTED" | "DELETE_PENDING" | "PROTECTION_UNAVAILABLE" | "OPERATION_PENDING";
  cleanupPending?: boolean;
  message?: string;
}

/**
 * Tear down a virtual server end-to-end and settle its billing. Shared by the
 * user-initiated DELETE route and the billing grace-expiry path so both behave
 * identically.
 *
 *   1. Delete the provider VM. An unconfirmed Linode deletion preserves the mapping.
 *   2. Release any Proxmox host route / on-demand vMAC.
 *   3. Mark the VM destroyed and close the legacy row and hourly meter.
 *   4. Remove the DB row only after cleanup succeeds.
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
export async function destroyServer(
  serverId: number,
  customer?: { customerId: string },
): Promise<DestroyServerResult> {
  const supabase = await createWorkerClient();
  // System cleanup and operator actions deliberately bypass customer locks.
  if (!customer) return performDestroy(supabase, serverId);
  return customerDestroy(supabase, serverId, customer.customerId,
    () => performDestroy(supabase, serverId, customer.customerId));
}

async function performDestroy(
  supabase: SupabaseClient,
  serverId: number,
  customerId?: string,
): Promise<DestroyServerResult> {
  const { data: server, error } = await supabase
    .from("servers")
    .select("id, vmid, node, ip, location, owner_id, status, billing_service_id, billing_end, provider, linode_id")
    .eq("id", serverId)
    .maybeSingle();

  if (error) return { success: false, message: error.message };
  if (!server) return { success: true, alreadyGone: true, message: "Server already deleted" };
  if (customerId && server.owner_id !== customerId) return { success: false, message: "Server ownership changed" };

  const provider = (server.provider as string | null) ?? "proxmox";

  const lease = provider === "linode" ? await acquireVmMutation(serverId, "delete", 300)
    .catch((err: unknown) => err instanceof VmLockError ? err : new VmLockError(503, "Unable to verify server availability.")) : null;
  if (lease instanceof VmLockError) {
    return { success: false, guardError: lease.status === 409 ? "OPERATION_PENDING" : "PROTECTION_UNAVAILABLE", message: lease.message };
  }
  try {
    const alreadyMarked = (server.status === "destroyed" || server.status === "error") && !!server.billing_end;
    if (provider === "linode" && !alreadyMarked) {
      const linodeId = Number(server.linode_id);
      if (!Number.isSafeInteger(linodeId) || linodeId <= 0) {
        return { success: false, providerFailed: true, message: "Missing provider mapping" };
      }
      try {
        const { deleteLinodeInstance } = await import(
          "@/lib/services/compute/providers/linode/lifecycle"
        );
        // The provider returns success on delete. A 404 is also terminal.
        await deleteLinodeInstance(linodeId);
      } catch (e) {
        console.error("[destroyServer] Linode cleanup failed for server", serverId,
          e instanceof Error ? e.message : e);
        const code = (e as { code?: string })?.code;
        return {
          success: false, providerFailed: true,
          providerUncertain: !["AUTH", "INVALID", "RATE_LIMIT", "CAPACITY"].includes(code ?? ""),
          message: "Could not confirm server deletion",
        };
      }
    }

    const vmid = server.vmid as number | undefined;
    const node = server.node as string | undefined;
    const hostId = server.location as string | undefined;

    if (provider === "proxmox" && vmid && vmid > 0 && node && hostId) {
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

    // The hourly sweep skips terminal rows even while meter cleanup is being
    // retried. Always attempt the meter close, including after a failed marker.
    let marked = alreadyMarked;
    if (!marked) {
      try {
        const billingEnd = new Date().toISOString();
        const mark = (status: "destroyed" | "error") => supabase.from("servers")
          .update({ status, billing_end: billingEnd }).eq("id", serverId);
        const { error: markError } = await mark("destroyed");
        if (markError?.code === "23514" && markError.message.includes("servers_status_check")) {
          // The original servers_status_check does not accept "destroyed".
          // Its "error" state is also non-billable. billing_end distinguishes
          // terminal teardown from a provider or provisioning error.
          const { error: fallbackError } = await mark("error");
          if (fallbackError) throw fallbackError;
        } else if (markError) {
          throw markError;
        }
        marked = true;
      } catch (e) {
        console.error("[destroyServer] Could not record deletion for server", serverId, e);
      }
    }

    let billingSettled = !server.billing_service_id;
    if (server.billing_service_id) {
      try {
        await closeActiveBilling({
          userId: server.owner_id ?? "unknown",
          serviceId: server.billing_service_id,
          serviceType: "compute",
          requireClosure: true,
          closeActive: () => BillingCredits.closeActiveCompute({ serviceId: server.billing_service_id }),
        });
        billingSettled = true;
      } catch (billErr) {
        console.error("[destroyServer] Billing cleanup pending for server", serverId, billErr);
      }
    }

    if (billingSettled && marked) {
      try {
        const { error: deleteErr } = await supabase.from("servers").delete().eq("id", serverId);
        if (deleteErr) throw deleteErr;
        return { success: true };
      } catch (e) {
        console.error("[destroyServer] Record cleanup failed for server", serverId, e);
      }
    }

    return {
      success: true,
      cleanupPending: true,
      message: billingSettled
        ? "Server deleted. Record cleanup is pending review."
        : "Server deleted. Final billing could not be settled and is pending review.",
    };
  } finally {
    await lease?.release();
  }
}
