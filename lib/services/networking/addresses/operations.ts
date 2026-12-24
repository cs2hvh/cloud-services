import { isIPv4, isIPv6 } from "node:net";
import { check, allowance, list, objects, owned, raw, read, type Context, type Item, type Plan, type Raw }
  from "@/lib/services/compute/providers/linode/network-registry";
import { ips } from "@/lib/services/compute/providers/linode/network-links";
import { planAddress } from "@/lib/services/compute/providers/linode/network-addresses";
import type { AddressCommand } from "./schema";

function idTags(ctx: Context, key: string) {
  return ["panel", "owner:" + ctx.server.owner, "reservation:" + key];
}

function checkReserved(row: Raw, ctx: Context, key: string, assigned: boolean, ip?: string) {
  const address = row.address;
  const target = row.assigned_entity == null ? null : raw(row.assigned_entity);
  const expected = assigned ? ctx.server.instance : null;
  const tags = idTags(ctx, key);
  check(typeof address === "string" && isIPv4(address) && (!ip || address === ip) &&
    address !== ctx.server.ip && row.region === ctx.server.region && row.type === "ipv4" &&
    row.public === true && row.reserved === true && !row.vpc_nat_1_1 && !row.shared &&
    row.linode_id === expected && (assigned ? target?.type === "linode" && target.id === expected : !target) &&
    Array.isArray(row.tags) && row.tags.length === tags.length && tags.every(t => (row.tags as string[]).includes(t)),
    "Unable to verify this reservation and its assignment.");
  return address;
}

export function v4(item: Item) {
  const address = item.provider_ref;
  check(address && isIPv4(address), "Invalid IP record.");
  return address;
}

export async function reservation(ctx: Context, key: string, address: string, attached: boolean) {
  return checkReserved(await read("/networking/reserved/ips/" + address), ctx, key, attached, address);
}

export async function unused(ctx: Context, kind: Item["kind"]) {
  allowance(ctx, kind);
  check(!ctx.items.some(item => item.kind === kind), "This server already uses its included slot.");
}

export async function verifySecondary(ctx: Context, address: string, reserved: boolean) {
  const { primary, ipv4 } = await ips(ctx);
  const row = primary.find(ip => ip.address === address);
  check(address !== ctx.server.ip && row && row.linode_id === ctx.server.instance && row.public === true &&
    row.type === "ipv4" && !row.vpc_nat_1_1 && !row.shared && Boolean(row.reserved) === reserved &&
    !objects(ipv4.shared).some(ip => ip.address === address) &&
    !objects(ipv4.vpc).some(ip => ip.nat_1_1 === address),
    "A directly assigned secondary IPv4 address is required.");
}

export async function unlinked(ctx: Context) {
  check(!ctx.items.some(i => i.kind === "lb_node") && !(await list(ctx.path + "/nodebalancers")).length,
    "Remove load balancer dependencies before changing the address.");
}

export async function assertAbsent(path: string) {
  const absent = await read(path).then(() => false, (e: { status?: number; code?: string }) =>
    e?.status === 404 || e?.code === "NOT_FOUND");
  check(absent, "Removal is not confirmed.");
}

export function ipv6Base(range: unknown, prefix: number) {
  check(typeof range === "string", "Missing routed range.");
  const [ip, mask, ...rest] = range.split("/");
  check(!rest.length && isIPv6(ip) && !ip.includes("%") && (mask == null || mask === String(prefix)),
    "The reported route is invalid.");
  return ip;
}

export async function ranges(ctx: Context) {
  const inventory = raw((await read(ctx.path + "/ips")).ipv6);
  const primary = raw(inventory.slaac);
  check(primary.linode_id === ctx.server.instance && typeof primary.address === "string" && isIPv6(primary.address),
    "Cannot verify the IPv6 route target.");
  return { primary: primary.address, blocks: objects(inventory.global) };
}

export async function verifyRoute(ctx: Context, ip: string, prefix: number) {
  const [block, network] = await Promise.all([
    read("/networking/ipv6/ranges/" + encodeURIComponent(ip)), ranges(ctx),
  ]);
  check(block.is_bgp === false && block.region === ctx.server.region && block.prefix === prefix &&
    ipv6Base(block.range, prefix) === ip && Array.isArray(block.linodes) && block.linodes.length === 1 &&
    block.linodes[0] === ctx.server.instance && network.blocks.length === 1 &&
    network.blocks[0].prefix === prefix && ipv6Base(network.blocks[0].range, prefix) === ip &&
    network.blocks[0].route_target === network.primary,
    "Cannot verify exclusive IPv6 routing to this server.");
}

export async function addressPlan(ctx: Context, key: string, cmd: AddressCommand): Promise<Plan> {
  switch (cmd.action) {
    case "allocate":
      await unused(ctx, cmd.kind);
      return planAddress(ctx, cmd.kind);
    case "release":
      return planAddress(ctx, cmd.kind, cmd);
    case "reserve": {
      await unused(ctx, "reserved_ipv4");
      check(ctx.vm.interface_generation === "legacy_config", "Reservation assignment requires boot-profile networking.");
      const meta = { attached: false };
      return {
        method: "POST", path: "/networking/reserved/ips", kind: "reserved_ipv4", meta,
        body: { region: ctx.server.region, tags: idTags(ctx, key) },
        async verify(row) {
          const address = checkReserved(row, ctx, key, false);
          await reservation(ctx, key, address, false);
          return { reference: address };
        },
      };
    }
    case "assign": {
      allowance(ctx, "reserved_ipv4");
      const previous = owned(ctx, "reserved_ipv4", cmd);
      const address = v4(previous);
      check(previous.meta.attached === false, "Already assigned.");
      check(ctx.vm.interface_generation === "legacy_config", "This address requires boot-profile networking.");
      const { primary } = await ips(ctx);
      check(!primary.some(row => row.address === address), "Address is already present.");
      await reservation(ctx, previous.id, address, false);
      return {
        kind: "reserved_ipv4", previous, method: "POST", path: "/networking/ips/assign",
        body: { region: ctx.server.region, assignments: [{ address, linode_id: ctx.server.instance }] },
        meta: { attached: true },
        async verify() {
          await reservation(ctx, previous.id, address, true);
          await verifySecondary(ctx, address, true);
          return { reference: address };
        },
      };
    }
    case "unreserve": {
      const previous = owned(ctx, "reserved_ipv4", cmd);
      const address = v4(previous);
      const attached = previous.meta.attached;
      check(typeof attached === "boolean", "Unknown reservation state.");
      await reservation(ctx, previous.id, address, attached);
      if (attached) {
        await unused(ctx, "public_ipv4");
        await unlinked(ctx);
        await verifySecondary(ctx, address, true);
      }
      const path = "/networking/reserved/ips/" + address;
      return {
        previous, remove: !attached, kind: attached ? "public_ipv4" : "reserved_ipv4", path, method: "DELETE", meta: {},
        async verify() {
          await assertAbsent(path);
          if (attached) await verifySecondary(ctx, address, false);
          return { reference: address };
        },
      };
    }
    case "route_ipv6": {
      await unused(ctx, "ipv6_range");
      const { prefix } = cmd;
      check(ctx.grants.ipv6_range?.prefix === prefix, "This prefix is not included.");
      const { primary, blocks } = await ranges(ctx);
      check(!blocks.length, "This VM already has a routed range.");
      return {
        kind: "ipv6_range", method: "POST", path: "/networking/ipv6/ranges",
        body: { linode_id: ctx.server.instance, prefix_length: prefix }, meta: { prefix },
        async verify(response) {
          const ip = ipv6Base(response.range, prefix);
          check(response.route_target === primary, "Unexpected IPv6 target.");
          await verifyRoute(ctx, ip, prefix);
          return { reference: ip + "/" + prefix };
        },
      };
    }
    case "remove_ipv6": {
      const previous = owned(ctx, "ipv6_range", cmd);
      const prefix = previous.meta.prefix;
      check(prefix === 56 || prefix === 64, "Invalid route.");
      const ip = ipv6Base(previous.provider_ref, prefix);
      await verifyRoute(ctx, ip, prefix);
      const path = "/networking/ipv6/ranges/" + encodeURIComponent(ip);
      return {
        kind: "ipv6_range", previous, path, method: "DELETE", remove: true, meta: previous.meta,
        async verify() {
          await assertAbsent(path);
          check(!(await ranges(ctx)).blocks.length, "The route is still present.");
          return { reference: ip + "/" + prefix };
        },
      };
    }
    default: throw new Error("Unexpected address operation");
  }
}
