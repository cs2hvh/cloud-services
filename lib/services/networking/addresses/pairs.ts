import type { VmLease } from "@/lib/services/compute/mutation-lock";
import { LinodeClient } from "@/lib/services/linode/client";
import { check, context, NetworkError, objects, owned, raw, read, uniqueKey, type Context, type Plan }
  from "@/lib/services/compute/providers/linode/network-registry";
import { checkNoShares } from "@/lib/services/compute/providers/linode/network-addresses";
import { ips } from "@/lib/services/compute/providers/linode/network-links";
import type { AddressCommand } from "./schema";
import { ipv6Base, ranges, reservation, unlinked, unused, v4, verifyRoute, verifySecondary } from "./operations";

type PairCommand = Extract<AddressCommand, { action: "move" | "share" }>;

export function pair(source: Context, target: Context) {
  check(source.server.owner === target.server.owner && source.server.id !== target.server.id &&
    source.server.region === target.server.region && source.server.instance !== target.server.instance &&
    [source, target].every(c => c.vm.status === "offline" && c.server.status === "stopped" &&
      c.items.every(item => item.state === "active")), "Choose two stopped servers in the same region with no pending operations.");
}

async function sharing(ctx: Context) {
  const inventory = await read(ctx.path + "/ips");
  const v6 = raw(inventory.ipv6);
  // Sharing replaces all prior failovers. Never submit a replacement if
  // another address, including a delegated IPv6 pool, might be displaced.
  check(!objects(v6.global).length && (v6.shared == null || !objects(v6.shared).length),
    "Resolve existing routed or shared IPv6 ranges first.");
  return objects(raw(inventory.ipv4).shared);
}

export async function sharePlan(target: Context, source: Context, cmd: Extract<AddressCommand, { action: "share" }>): Promise<Plan> {
  pair(source, target);
  const original = owned(source, "public_ipv4", cmd);
  const address = v4(original);
  await unused(target, "ipv4_share");
  check(target.grants.ipv4_share?.failover_ready === true, "IP failover must be approved and configured first.");
  await verifySecondary(source, address, false);
  await unlinked(source);
  check(!(await sharing(target)).length, "The receiving server already has shared addresses.");
  return {
    kind: "ipv4_share", path: "/networking/ips/share", method: "POST",
    body: { ips: [address], linode_id: target.server.instance }, meta: { source: original.id },
    async verify() {
      const entries = await sharing(target);
      check(entries.length === 1 && entries[0].address === address, "IP sharing is not confirmed.");
      return { reference: address };
    },
  };
}

export async function unsharePlan(ctx: Context, cmd: Extract<AddressCommand,{ action: "unshare" }>): Promise<Plan> {
  const previous = owned(ctx, "ipv4_share", cmd);
  const current = await sharing(ctx);
  const address = v4(previous);
  check(current.length === 1 && current[0].address === address, "The shared address list has changed.");
  return {
    kind: "ipv4_share", path: "/networking/ips/share", method: "POST", previous, remove: true,
    body: { ips: [], linode_id: ctx.server.instance }, meta: previous.meta,
    async verify() {
      check(!(await sharing(ctx)).length, "IP sharing removal is not confirmed.");
      return { reference: address };
    },
  };
}

export async function moveAddress(source: Context, target: Context, cmd: Extract<PairCommand, { action: "move" }>,
  leases: Map<number, VmLease>) {
  pair(source, target);
  const item = owned(source, cmd.kind, cmd);
  await unused(target, cmd.kind);
  const verify = async (from: Context, to: Context) => {
    if (cmd.kind === "ipv6_range") {
      const prefix = item.meta.prefix;
      check((prefix === 56 || prefix === 64) && target.grants.ipv6_range?.prefix === prefix, "Incompatible IPv6 allowance.");
      const ip = ipv6Base(item.provider_ref, prefix);
      await verifyRoute(from, ip, prefix);
      check(!(await ranges(to)).blocks.length, "The destination already has a routed range.");
      return ip + "/" + prefix;
    }
    check([from, to].every(ctx => ctx.vm.interface_generation === "legacy_config"), "A move requires two boot-profile servers.");
    const address = v4(item);
    if (cmd.kind === "reserved_ipv4") {
      check(item.meta.attached === true, "Assign the reservation first.");
      await reservation(from, item.id, address, true);
    }
    await verifySecondary(from, address, cmd.kind === "reserved_ipv4");
    const secondary = await ips(to);
    check(!secondary.primary.some(row => row.address === address) &&
      !objects(secondary.ipv4.shared).some(row => row.address === address), "The other VM already has this address.");
    return address;
  };
  await Promise.all([checkNoShares(source, item.id), unlinked(source), unlinked(target)]);
  const address = await verify(source, target);
  const marker = uniqueKey();
  const token = { p_owner: source.server.owner, p_key: item.id, p_marker: marker };
  const { data, error } = await source.db.rpc("begin_vm_address_move", {
    ...token, p_revision: item.updated_at, p_source: source.server.id, p_target: target.server.id,
    p_instance: source.server.instance, p_target_instance: target.server.instance,
    p_source_lease: leases.get(source.server.id)?.token, p_target_lease: leases.get(target.server.id)?.token,
  });
  check(!error && data === true, "Could not reserve this move. Refresh both servers.");
  let outcome = "review";
  let accepted = false;
  try {
    await LinodeClient.request("POST", "/networking/ips/assign", {
      region: target.server.region, assignments: [{ address, linode_id: target.server.instance }],
    }, { retry: false, timeout: 25_000 });
    accepted = true;
    // Both machines must still belong to the customer after the move.
    const [a,b] = await Promise.all([context(source.db, source.server), context(target.db, target.server)]);
    await verify(b, a);
    outcome = "confirmed";
  } catch (e) {
    if (!accepted && [400,401,403,404,409,422,429].includes((e as { status?: number })?.status ?? 0)) outcome = "declined";
  }
  try {
    const receipt = await source.db.rpc("finish_vm_address_move", { ...token, p_result: outcome });
    if (receipt.error || receipt.data !== true) outcome = "review";
  } catch { outcome = "review"; }
  if (outcome === "review") throw new NetworkError(503, "Address move unconfirmed. Operator review is required.", true);
  check(outcome === "confirmed", "The provider declined the address move. No retry was submitted.");
}
