import { isIPv4 } from "node:net";
import { z } from "zod";
import { allowance, check, list, objects, owned, positive, read, registry, resourceName } from "./network-registry";
import type { Context, Plan, Raw } from "./network-registry";
import { ips } from "./network-links";

type Selection = { key: string; revision: string };

function removable(address: Raw, id: number, isPublic: boolean) {
  return address.linode_id === id && address.public === isPublic && address.type === "ipv4" &&
    !address.interface_id && !address.vpc_nat_1_1 && !address.reserved && !address.shared &&
    typeof address.address === "string" && isIPv4(address.address);
}

export async function checkNoShares(ctx: Context, itemId: string) {
  const { data, error } = await ctx.db.from(registry).select("id").eq("kind", "ipv4_share")
    .eq("meta->>source", itemId).neq("state", "removed").limit(1);
  check(!error && Array.isArray(data) && data.length === 0, "Remove IP sharing before changing this address.");
}

export async function planAddress(ctx: Context, kind: "public_ipv4" | "private_ipv4", release?: Selection): Promise<Plan> {
  check(ctx.vm.interface_generation === "legacy_config", "Standalone IPv4 management requires boot-profile networking.");
  const isPublic = kind === "public_ipv4";
  const { primary, priv, ipv4 } = await ips(ctx);
  const path = ctx.path + "/ips";
  const rows = isPublic ? primary : priv;
  const existing = new Set([...primary, ...priv].map(ip => ip.address));
  if (release) {
    const previous = owned(ctx, kind, release);
    const address = previous.provider_ref;
    const found = rows.find(item => item.address === address);
    check(found && removable(found, ctx.server.instance, isPublic) && address !== ctx.server.ip &&
      (!isPublic || primary.length > 1) && ctx.vm.ipv4 instanceof Array && ctx.vm.ipv4.includes(address) &&
      ctx.vm.ipv4[0] !== address && ![...objects(ipv4.shared), ...objects(ipv4.reserved)].some(i => i.address === address) &&
      !objects(ipv4.vpc).some(i => i.nat_1_1 === address) && !(await list(ctx.path + "/nodebalancers")).length &&
      !ctx.items.some(row => row.kind === "lb_node"),
    "Only a managed secondary address without NAT, sharing or load balancers can be removed.");
    if (isPublic) await checkNoShares(ctx, previous.id);
    const detail = await read(path + "/" + address);
    check(detail.address === address && removable(detail, ctx.server.instance, isPublic),
      "The address is no longer directly assigned to this VM. Refresh its IP inventory.");
    return {
      kind, method: "DELETE", path: path + "/" + address, previous, remove: true, meta: previous.meta,
      async verify() {
        const after = await ips(ctx);
        check(![...after.priv, ...after.primary].some(item => item.address === address), "IP release is not confirmed.");
        return { reference: address! };
      },
    };
  }
  allowance(ctx, kind);
  check(isPublic || !priv.length, "A private IPv4 address already exists.");
  return {
    kind, method: "POST", path, body: { type: "ipv4", public: isPublic }, meta: {},
    async verify(response) {
      check(removable(response, ctx.server.instance, isPublic) && !existing.has(response.address), "Unexpected address.");
      const fresh = await ips(ctx);
      check((isPublic ? fresh.primary : fresh.priv).some(item =>
        item.address === response.address && removable(item, ctx.server.instance, isPublic)), "IP allocation is not confirmed.");
      return { reference: String(response.address) };
    },
  };
}

const target = z.object({
  balancer: z.number().int().positive(), listener: z.number().int().positive(),
  port: z.union([z.literal(80), z.literal(443), z.literal(8080), z.literal(8443)]),
  binding: z.string().uuid(),
});

export function approvedBackend(input: unknown) {
  const parsed = target.safeParse(input);
  return parsed.success ? parsed.data : null;
}

// This is a named, operator-provisioned pool. Customer input cannot select
// arbitrary accounts, load balancers, ports, endpoints or addresses.
export async function planBackend(ctx: Context, key: string, release?: Selection): Promise<Plan> {
  const previous = release ? owned(ctx, "lb_node", release) : undefined;
  check(!previous?.meta.managed_lb_id, "Manage this backend from its load balancer.");
  const config = approvedBackend(previous ? previous.meta : allowance(ctx, "lb_node"));
  const address = ctx.items.find(row => row.kind === "private_ipv4" && row.state === "active")?.provider_ref;
  check(config && address && isIPv4(address), "An approved listener and a managed private IPv4 address are required.");
  const base = "/nodebalancers/" + config.balancer;
  const listener = base + "/configs/" + config.listener;
  const host = await read(base);
  check(host.id === config.balancer && host.region === ctx.server.region && host.backend_connectivity === "legacy" &&
    Array.isArray(host.tags) && host.tags.includes("owner:" + ctx.server.owner) &&
    host.tags.includes("vm-pool:" + config.binding) && !host.lke_cluster &&
    !host.tags.some(tag => typeof tag === "string" && /^owner:/i.test(tag) && tag !== "owner:" + ctx.server.owner),
  "Could not verify the approved load balancer.");
  const cfg = await read(listener);
  check(cfg.id === config.listener && cfg.nodebalancer_id === config.balancer &&
    ["http", "https", "tcp"].includes(String(cfg.protocol)), "Unsupported listener.");
  const endpoint = address + ":" + config.port;
  const path = listener + "/nodes";
  const [nodes, inv, known] = await Promise.all([
    list(path), ips(ctx),
    ctx.db.from(registry).select("*", { count: "exact" })
      .eq("owner_id", ctx.server.owner).eq("kind", "lb_node").neq("state", "removed")
      .eq("meta->>binding", config.binding).eq("meta->>listener", String(config.listener)),
  ]);
  check(inv.priv.some(item => item.address === address && removable(item, ctx.server.instance, false)),
    "Private address is no longer assigned to this server.");
  check(!known.error && known.data && known.count === known.data.length && known.data.length === nodes.length &&
    nodes.every(node => known.data.some(item =>
      item.state === "active" && item.meta.balancer === config.balancer && item.provider_ref === String(node.id) &&
      node.label === resourceName(item.id) && node.address === item.meta.endpoint)),
  "The listener contains unresolved or externally managed backends.");
  if (previous) {
    const node = nodes.find(n => String(n.id) === previous.provider_ref);
    check(node && node.address === endpoint && node.label === resourceName(previous.id), "This backend changed.");
    return {
      kind: "lb_node", previous, remove: true, meta: previous.meta,
      method: "DELETE", path: path + "/" + positive(node.id),
      async verify() {
        check(!(await list(path)).some(record => record.id === node.id), "Backend removal is not confirmed.");
        return { reference: String(node.id) };
      },
    };
  }
  check(!nodes.some(node => node.address === endpoint), "This backend is already attached.");
  const label = resourceName(key);
  return {
    kind: "lb_node", method: "POST", path, meta: { ...config, endpoint },
    body: { label, address: endpoint, mode: "accept", weight: 100 },
    async verify(response) {
      check(response.address === endpoint && response.label === label && response.config_id === config.listener &&
        response.nodebalancer_id === config.balancer, "The new backend is not confirmed.");
      return { reference: String(positive(response.id)) };
    },
  };
}
