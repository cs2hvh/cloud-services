import { AuditLogService } from "@/lib/audit";
import { createWorkerClient } from "@/lib/supabase/server";
import { acquireVmMutation, VmLockError, type VmLease } from "@/lib/services/compute/mutation-lock";
import { machine } from "@/lib/services/compute/providers/linode/network-handler";
import { check, context, execute, NetworkError, uniqueKey } from "@/lib/services/compute/providers/linode/network-registry";
import { updateSettings, UnavailableChange } from "@/lib/services/compute/providers/linode/management";
import { addressCommand } from "./schema";
import { addressIndex, addressDetail } from "./inventory";
import { addressPlan } from "./operations";
import { moveAddress, sharePlan, unsharePlan } from "./pairs";

const headers = { "Cache-Control": "private, no-store" };
const error = (status: number, message: string) => Response.json({ message }, { status, headers });
const reply = (data: unknown) => Response.json({ data }, { headers });

export async function addresses(req: Request, owner: string, id?: number) {
  const leases = new Map<number, VmLease>();
  let uncertain = false;
  let action: string | undefined;
  let success = false;
  let peerId: number | undefined;
  try {
    const db = await createWorkerClient();
    if (id === undefined && req.method === "GET") return reply(await addressIndex(db, owner));
    if (id == null || !Number.isSafeInteger(id) || id < 1) return error(400, "Choose a valid server.");
    if (req.method === "GET") {
      const row = await machine(db, id, owner);
      return reply(await addressDetail(await context(db, row)));
    }
    if (req.method !== "POST") return error(405, "Unsupported method.");
    if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json")
      return error(415, "Use JSON for address changes.");
    const request = addressCommand.safeParse(await req.json().catch(() => null));
    if (!request.success) return error(400, "Check the address, server confirmation and requested options.");
    const cmd = request.data;
    peerId = "peer" in cmd ? cmd.peer : undefined;
    check(peerId !== id, "Select another server.");
    // Verify both owners before taking any locks. Deterministic lock order
    // prevents opposing moves from holding leases on each other's VMs.
    const ids = (peerId ? [id,peerId] : [id]).sort((a,b) => a-b);
    const before = new Map(await Promise.all(ids.map(async key => [key, await machine(db, key, owner)] as const)));
    for (const key of ids) leases.set(key, await acquireVmMutation(key, "network", 240));
    async function locked(key: number, name: string) {
      const row = await machine(db, key, owner);
      check(before.get(key)?.instance === row.instance && row.name === name, "Server identity changed. Check the exact name.");
      const state = await context(db, row);
      check(state.items.every(item => item.state === "active"), "An earlier network request requires review.");
      return state;
    }
    const ctx = await locked(id, cmd.name);
    action = cmd.action;
    if (cmd.action === "reverse_dns") {
      check((ctx.server.status === "running" && ctx.vm.status === "running") ||
        (ctx.server.status === "stopped" && ctx.vm.status === "offline"), "Wait for a stable VM state.");
      await updateSettings(ctx.server.instance, { action: cmd.action, address: cmd.address, hostname: cmd.hostname });
    } else {
      check(ctx.server.status === "stopped" && ctx.vm.status === "offline", "Stop the server before changing addresses.");
      const key = uniqueKey();
      if (cmd.action === "move" || cmd.action === "share") {
        const target = await locked(cmd.peer, cmd.peerName);
        if (cmd.action === "move") await moveAddress(ctx, target, cmd, leases);
        else await execute(target, key, cmd.action, await sharePlan(target, ctx, cmd));
      } else {
        const plan = cmd.action === "unshare" ? await unsharePlan(ctx, cmd) : await addressPlan(ctx, key, cmd);
        await execute(ctx, key, cmd.action, plan);
      }
    }
    success = true;
    return reply({ confirmed: true });
  } catch (e) {
    if (e instanceof VmLockError) return error(e.status, e.message);
    if (e instanceof NetworkError) {
      uncertain = e.uncertain;
      return error(e.status, e.message);
    }
    if (e instanceof UnavailableChange) return error(409, e.message);
    if (action === "reverse_dns" && (e as { status?: number })?.status === 400)
      return error(422, "Check that forward DNS resolves to this address.");
    return error(502, "Could not verify address data. Refresh the inventory before trying again.");
  } finally {
    if (!uncertain) await Promise.all([...leases.values()].map(lease => lease.release()));
    if (action) await AuditLogService.create({
      user_id: owner, user_role: "user", action: "update", service_type: "compute", service_id: String(id),
      metadata: { operation: "network.address." + action, success, review_required: uncertain, peer: peerId },
    }).catch(() => console.warn("[network] Could not record address audit."));
  }
}
