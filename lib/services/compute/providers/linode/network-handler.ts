import { z } from "zod";
import { planVpcChange } from "@/lib/services/networking/networks/changes";
import { alias, block, projectVpc } from "@/lib/services/networking/networks/shape";
import { createWorkerClient } from "@/lib/supabase/server";
import { AuditLogService } from "@/lib/audit";
import { acquireVmMutation, VmLockError } from "@/lib/services/compute/mutation-lock";
import type { VmLease } from "@/lib/services/compute/mutation-lock";
import type { SupabaseClient } from "@supabase/supabase-js";
import { adminRule, firewallChange, firewallConfig } from "./firewall-actions";
import { approvedBackend, planAddress, planBackend } from "./network-addresses";
import { migrationPreview, peers, planLink, planUpgrade, planVpc } from "./network-links";
import { editOptions, planNetworkEdit } from "./network-updates";
import { check, context, execute, list, NetworkError, positive, product, uniqueKey } from "./network-registry";
import type { Context, Machine, Plan } from "./network-registry";

const confirmation = { name: z.string().min(1).max(128), acknowledged: z.literal(true) };
const selection = { key: z.string().uuid(), revision: z.string().min(1).max(80) };
export const networkChange = z.discriminatedUnion("action", [
  z.object({ action: z.literal("preview") }).strict(),
  z.object({ action: z.literal("upgrade"), ...confirmation, token: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  z.object({ action: z.literal("create_vpc"), ...confirmation, block, label: alias.optional(), pool: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("expand_vpc"), ...confirmation, ...selection }).strict(),
  z.object({ action: z.literal("rename_vpc"), ...confirmation, ...selection, label: alias }).strict(),
  z.object({ action: z.literal("add_subnet"), ...confirmation, ...selection, block, label: alias }).strict(),
  z.object({ action: z.literal("rename_subnet"), ...confirmation, ...selection, subnet: selection.key, label: alias }).strict(),
  z.object({ action: z.literal("remove_subnet"), ...confirmation, ...selection, subnet: selection.key }).strict(),
  z.object({ action: z.literal("attach_vpc"), ...confirmation, ...selection, subnet: selection.key.optional() }).strict(),
  z.object({ action: z.literal("attach_vlan"), ...confirmation, host: z.number().int().min(2).max(253) }).strict(),
  z.object({ action: z.literal("allocate"), ...confirmation, kind: z.enum(["private_ipv4", "public_ipv4"]) }).strict(),
  z.object({ action: z.literal("add_backend"), ...confirmation }).strict(),
  z.object({ action: z.literal("create_firewall"), ...confirmation, config: firewallConfig }).strict(),
  z.object({ action: z.literal("edit_firewall"), ...confirmation, ...selection, config: firewallConfig }).strict(),
  z.object({ action: z.literal("reapply_firewall"), ...confirmation, ...selection }).strict(),
  z.object({ action: z.literal("restore_firewall"), ...confirmation, ...selection }).strict(),
  z.object({ action: z.literal("set_vpc_address"), ...confirmation, ...selection,
    host: z.number().int().min(2).max(253), current: z.string().ip({ version: "v4" }) }).strict(),
  z.object({ action: z.literal("order_private"), ...confirmation, ...selection,
    first: z.enum(["vpc", "vlan"]), vlanKey: selection.key, vlanRevision: selection.revision }).strict(),
  z.object({ action: z.literal("prefer_public"), ...confirmation, ...selection }).strict(),
  z.object({ action: z.literal("remove"), ...confirmation, kind: product.exclude(["upgrade"]), ...selection }).strict(),
]);

export async function machine(db: SupabaseClient, serverId: number, owner: string): Promise<Machine> {
  const { data: row, error } = await db.from("servers")
    .select("id,name,provider,linode_id,location,status,ip,customer_delete_started_at,billing_end")
    .eq("id", serverId).eq("owner_id", owner).maybeSingle();
  if (error) throw new NetworkError(503, "Cannot verify the server.");
  if (!row) throw new NetworkError(404, "Server not found.");
  check(row.provider === "linode" && row.location && !row.customer_delete_started_at && !row.billing_end,
    "Network changes are unavailable for this server.");
  return { id: serverId, owner, instance: positive(Number(row.linode_id)), region: row.location,
    name: row.name, ip: row.ip, status: row.status };
}

export async function networkInventory(ctx: Context) {
  const [balancers, networks] = await Promise.all([
    list(ctx.path + "/nodebalancers").catch(() => null), peers(ctx, "vpc"),
  ]);
  const vpc = networks.find(record => record.state === "active");
  const admin = adminRule(ctx.grants.firewall);
  const backend = approvedBackend(ctx.grants.lb_node);
  const managedBackend = ctx.items.some(item => item.kind === "lb_node" && item.meta.managed_lb_id != null);
  const groupedVlan = z.string().uuid().safeParse(ctx.grants.vlan?.group).success;
  const firewall = ctx.items.find(r => r.kind === "firewall" && r.state === "active");
  let reapplyReason: string | null = null;
  let restoreAvailable = false;
  if (firewall && admin && ctx.vm.status === "offline" && ctx.server.status === "stopped") {
    // Build the read-only plan to report the exact eligibility constraint.
    // Re-run all checks inside the lease when an action is submitted.
    try {
      await firewallChange(ctx, firewall.id, "reapply", undefined, { key: firewall.id, revision: firewall.updated_at });
    } catch (error) {
      reapplyReason = error instanceof NetworkError ? error.message : "Firewall assignment verification is unavailable.";
      if (ctx.grants.firewall?.restore_revision === firewall.updated_at) {
        restoreAvailable = await firewallChange(ctx, firewall.id, "restore", undefined,
          {key: firewall.id, revision: firewall.updated_at}).then(() => true, () => false);
      }
    }
  }
  return {
    reapplyReason, restoreAvailable,
    editOptions: await editOptions(ctx, vpc),
    active: ctx.vm.status === "offline" && ctx.server.status === "stopped",
    pending: ctx.items.some(row => row.state !== "active"),
    legacy: ctx.vm.interface_generation === "legacy_config",
    included: Object.keys(ctx.grants).filter(k => product.safeParse(k).success &&
      (k !== "vlan" || groupedVlan) && (k !== "lb_node" || !managedBackend)),
    managementPort: admin?.port ?? null, backendPort: backend?.port ?? null,
    loadBalancers: balancers ? balancers.length : null,
    network: vpc ? projectVpc(vpc) : null,
    resources: ctx.items.flatMap(row => {
      const kind = product.safeParse(row.kind);
      if (!kind.success || (kind.data === "lb_node" && managedBackend)) return [];
      const config = row.kind === "firewall" ? firewallConfig.safeParse(row.meta.config) : null;
      return [{
        key: row.id, kind: kind.data, state: row.state, revision: row.updated_at,
        address: row.kind.endsWith("ipv4") ? row.provider_ref :
          row.kind === "vlan" ? String(row.meta.ip) : row.kind === "lb_node" ? String(row.meta.endpoint) :
          row.kind.startsWith("vpc") ? String(row.meta.cidr) : null,
        rules: config?.success ? config.data : null,
      }];
    }),
  };
}
export type NetworkInventory = Awaited<ReturnType<typeof networkInventory>>;

async function plan(ctx: Context, key: string, cmd: Exclude<z.infer<typeof networkChange>, { action: "preview" }>,
  leases: VmLease[]): Promise<Plan> {
  async function network() {
    const [record] = await peers(ctx, "vpc");
    check(record && record.state === "active", "No active VPC in this region.");
    if (record.server_id !== ctx.server.id) {
      leases.push(await acquireVmMutation(record.server_id, "network"));
      const parent = await machine(ctx.db, record.server_id, ctx.server.owner);
      check(parent.instance === record.instance_id && parent.region === record.region, "The managing VM changed.");
    }
    const [fresh] = await peers(ctx, "vpc");
    check(fresh?.id === record.id && fresh.state === "active" && fresh.server_id === record.server_id &&
      fresh.instance_id === record.instance_id && fresh.updated_at === record.updated_at,
    "VPC membership changed.");
    return fresh;
  }
  switch (cmd.action) {
    case "upgrade": return planUpgrade(ctx, cmd.token);
    case "create_vpc": return planVpc(ctx, key, cmd.block, undefined, cmd);
    case "expand_vpc":
    case "rename_vpc":
    case "add_subnet":
    case "rename_subnet":
    case "remove_subnet":
      return planVpcChange(ctx, key, cmd);
    case "attach_vpc": {
      const target = await network();
      check(cmd.key === target.id && cmd.revision === target.updated_at, "Refresh to confirm this VPC.");
      return planLink(ctx, "vpc_link", null, target, undefined, cmd.subnet);
    }
    case "attach_vlan": return planLink(ctx, "vlan", cmd.host);
    case "allocate": return planAddress(ctx, cmd.kind);
    case "add_backend": return planBackend(ctx, key);
    case "create_firewall": return firewallChange(ctx, key, "create", cmd.config);
    case "edit_firewall": return firewallChange(ctx, key, "update", cmd.config, cmd);
    case "reapply_firewall": return firewallChange(ctx, key, "reapply", undefined, cmd);
    case "restore_firewall": return firewallChange(ctx, key, "restore", undefined, cmd);
    case "set_vpc_address":
    case "order_private":
    case "prefer_public":
      return planNetworkEdit(ctx, await network(), cmd);
    case "remove": {
      switch (cmd.kind) {
        case "firewall": return firewallChange(ctx, key, "delete", undefined, cmd);
        case "vpc": return planVpc(ctx, key, null, cmd);
        case "vpc_link": return planLink(ctx, cmd.kind, null, await network(), cmd);
        case "vlan": return planLink(ctx, cmd.kind, null, undefined, cmd);
        case "lb_node": return planBackend(ctx, key, cmd);
        default: return planAddress(ctx, cmd.kind, cmd);
      }
    }
  }
}

export async function manageNetworks(req: Request, id: number, user: string, privateOnly = false) {
  const reply = (data: unknown) => Response.json({ data }, { headers: { "Cache-Control": "private, no-store" } });
  const reject = (message: string, status: number) => Response.json({ message }, { status });
  if (!Number.isSafeInteger(id) || id < 1) return reject("Invalid VM.", 400);
  const leases: VmLease[] = [];
  let hold = false;
  let operation: string | null = null;
  let success = false;
  try {
    const db: SupabaseClient = await createWorkerClient();
    const initial = await machine(db, id, user);
    if (req.method === "GET") return reply(await networkInventory(await context(db, initial)));
    const parsed = networkChange.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return reject("Check the requested changes and confirmation fields.", 400);
    const cmd = parsed.data;
    if (privateOnly && !(cmd.action === "remove" ? ["vpc", "vpc_link", "vlan"].includes(cmd.kind) :
      ["preview", "upgrade", "create_vpc", "expand_vpc", "rename_vpc", "add_subnet", "rename_subnet", "remove_subnet",
        "attach_vpc", "attach_vlan", "set_vpc_address", "order_private", "prefer_public"].includes(cmd.action))) {
      return reject("Unsupported private network action.", 400);
    }
    leases.push(cmd.action === "reapply_firewall"
      ? await acquireVmMutation(id, "network.firewall.apply", 180) : await acquireVmMutation(id, "network"));
    const server = await machine(db, id, user);
    check(server.instance === initial.instance, "The server changed. Refresh first.");
    const ctx = await context(db, server);
    check(!ctx.items.some(item => item.state !== "active"), "An outstanding operation requires review.");
    check(server.status === "stopped" && ctx.vm.status === "offline", "Stop the VM and wait for shutdown to finish first.");
    if (cmd.action === "preview") {
      const preview = await migrationPreview(ctx);
      return reply({ token: preview.token, ip: server.ip });
    }
    check(cmd.name === server.name, "Enter the exact VM name.");
    operation = cmd.action === "remove" || cmd.action === "allocate" ? cmd.action + "." + cmd.kind : cmd.action;
    const key = uniqueKey();
    const change = await plan(ctx, key, cmd, leases);
    await execute(ctx, key, operation, change);
    success = true;
    if (cmd.action === "reapply_firewall") {
      hold = true;
      return Response.json({ data: { confirmed: false, pending: true } }, { status: 202 });
    }
    return reply({ confirmed: true });
  } catch (error) {
    if (error instanceof NetworkError) {
      hold = error.uncertain;
      return reject(error.message, error.status);
    }
    if (error instanceof VmLockError) return reject(error.message, error.status);
    return reject("Could not verify network state. Refresh the inventory and check eligibility.", 502);
  } finally {
    if (!hold) await Promise.all(leases.map(lease => lease.release()));
    if (operation) {
      await AuditLogService.create({
        user_id: user, user_role: "user", action: "update", service_type: "compute", service_id: String(id),
        metadata: { operation: "compute.network." + operation, success, review_required: hold && !success },
        user_agent: req.headers.get("user-agent") ?? undefined,
      }).catch(() => console.warn("[VM networking] Could not record audit event"));
    }
  }
}
