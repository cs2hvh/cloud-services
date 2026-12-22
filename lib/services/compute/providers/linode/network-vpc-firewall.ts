import { z } from "zod";
import { check, list, NetworkError, objects, positive, raw, read } from "./network-registry";
import type { Context, Raw } from "./network-registry";

// This is a service-only grant. The client cannot supply a firewall ID or binding.
const selection = z.object({
  firewall_id: z.number().int().positive().safe(),
  firewall_binding: z.string().uuid(),
}).strict();

export type VpcPolicy = z.infer<typeof selection>;

export function vpcPolicy(config: Raw): VpcPolicy | null {
  if (!Object.keys(config).length) return null; // Provider-selected VPC default.
  const parsed = selection.safeParse(config);
  check(parsed.success, "The dedicated VPC firewall configuration is incomplete. Contact support.");
  return parsed.data;
}

// Existing links created with the provider default have no binding key.
// A verified removal uses the original binding even if an allowance expired.
export function savedVpcPolicy(meta: Raw): VpcPolicy | null {
  return Object.hasOwn(meta, "firewall_binding")
    ? vpcPolicy({ firewall_id: meta.firewall, firewall_binding: meta.firewall_binding }) : null;
}

function checkOwner(ctx: Context, vm: Raw) {
  const { instance, owner, region, status } = ctx.server;
  check(vm.id === instance && vm.region === region && vm.interface_generation === "linode" &&
    vm.status === "offline" && status === "stopped" && Array.isArray(vm.tags) &&
    vm.tags.includes("panel") && vm.tags.includes("owner:" + owner) &&
    vm.tags.every(tag => typeof tag === "string" && (!/^owner:/i.test(tag) || tag === "owner:" + owner)),
  "Could not verify ownership or shutdown of the server.");
}

function sameInterface(entity: Raw, instance: number, interfaceId: number) {
  if (entity.type !== "linode_interface" || entity.id !== interfaceId) return false;
  const parent = raw(entity.parent_entity);
  return parent.type === "linode" && parent.id === instance;
}

// Compare both provider views. An empty device page alone is insufficient for
// adoption, and a firewall in any default slot cannot be dedicated to one VM.
export async function verifyVpcPolicy(ctx: Context, policy: VpcPolicy, interfaceId: number | null) {
  const { server } = ctx;
  checkOwner(ctx, ctx.vm);
  const path = "/networking/firewalls/" + policy.firewall_id;
  const [settings, firewall, devices] = await Promise.all([
    read("/networking/firewalls/settings"), read(path), list(path + "/devices"),
  ]);
  const defaults = raw(settings.default_firewall_ids);
  check(["linode", "nodebalancer", "public_interface", "vpc_interface"].every(k => k in defaults) &&
    Object.values(defaults).every(n => n === null || (positive(n) !== policy.firewall_id)),
  "The selected VPC firewall must be separate from all default policies.");
  const markers = ["panel", "owner:" + server.owner, "vm:" + server.id, "vm-vpc:" + policy.firewall_binding];
  const tags = firewall.tags;
  check(firewall.id === policy.firewall_id && firewall.status === "enabled" &&
    Array.isArray(tags) && tags.length === markers.length && markers.every(tag => tags.includes(tag)),
  "The dedicated VPC firewall is disabled or does not match this VM.");
  const entities = objects(firewall.entities);
  if (interfaceId === null) {
    check(!entities.length && !devices.length, "The dedicated VPC firewall must be unassigned.");
  } else {
    check(devices.length === 1 && entities.length === 1 &&
      sameInterface(entities[0], server.instance, interfaceId) &&
      sameInterface(raw(devices[0].entity), server.instance, interfaceId),
    "The dedicated VPC firewall is not exclusively attached to this interface.");
  }
}

// Repeat sensitive checks after reserving the operation and before submitting.
// No external mutation has been attempted if this preflight fails.
export async function vpcPreflight(ctx: Context, policy: VpcPolicy, interfaceId: number | null) {
  try {
    const vm = await read(ctx.path);
    checkOwner(ctx, vm);
    if (interfaceId === null) {
      const { data, error } = await ctx.db.from("compute_vm_network_allowances").select("config")
        .eq("server_id", ctx.server.id).eq("owner_id", ctx.server.owner)
        .eq("kind", "vpc").eq("included", true).maybeSingle();
      const current = !error && data ? vpcPolicy(raw(data.config)) : null;
      check(current?.firewall_id === policy.firewall_id && current.firewall_binding === policy.firewall_binding,
        "The VPC allowance changed. Refresh the inventory.");
    }
    await verifyVpcPolicy(ctx, policy, interfaceId);
  } catch (error) {
    if (error instanceof NetworkError) throw error;
    throw new NetworkError(409, "Could not verify the dedicated VPC firewall. No change was submitted.");
  }
}
