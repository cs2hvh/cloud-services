import { interfaceRows } from "./interfaces";
import { matchesLink, publicRoute, topology, verifyVpc, vlan } from "./network-links";
import { allowance, check, NetworkError, objects, owned, positive, raw, read } from "./network-registry";
import type { Context, Item, Plan, Raw } from "./network-registry";
import { savedVpcPolicy, verifyVpcPolicy } from "./network-vpc-firewall";

type Selection = { key: string; revision: string };
type Change = { action: "set_vpc_address"; host: number; current: string }
  | { action: "order_private"; first: "vpc" | "vlan"; vlanKey: string; vlanRevision: string }
  | { action: "prefer_public" };

function noEntries(value: unknown) {
  return value == null || (Array.isArray(value) && !value.length);
}

// Refuse to replace a multi-address or NAT-enabled configuration using the
// single-address editor. The modern PUT drops any omitted addresses.
function secondaryAddress(row: Raw, legacy: boolean) {
  if (legacy) {
    const ip = raw(row.ipv4);
    check(!ip.nat_1_1 && noEntries(row.ip_ranges) && !row.ipv6 && typeof ip.vpc === "string",
      "Address changes require one IPv4 address without NAT, additional ranges or IPv6.");
    return ip.vpc;
  }
  const vpc = raw(row.vpc);
  const ipv4 = raw(vpc.ipv4);
  const addresses = objects(ipv4.addresses);
  check(addresses.length === 1 && addresses[0].primary === true && typeof addresses[0].address === "string" &&
    !addresses[0].nat_1_1_address && !ipv4.natgateway && noEntries(ipv4.ranges) && !vpc.ipv6,
    "Address changes require a single primary VPC IPv4 address without NAT, ranges or IPv6.");
  return addresses[0].address;
}

async function verified(ctx: Context, link: Item, network: Item) {
  check(network.id === link.meta.network && network.owner_id === ctx.server.owner && network.region === ctx.server.region &&
    network.state === "active" && String(network.provider_ref) === String(link.meta.vpc),
    "Cannot verify the parent network and subnet.");
  const { net } = await verifyVpc(ctx, network, { id: positive(link.meta.subnet) });
  check(net.ipv4 === link.meta.cidr, "Cannot verify the parent network and subnet.");
  const prefix = /^10\.89\.(\d{1,3})\.0\/24$/.exec(String(net.ipv4));
  check(prefix && Number(prefix[1]) <= 255, "Only managed /24 subnets support address selection.");
  const t = await topology(ctx);
  check(t.profile === link.meta.profile, "The boot profile has changed.");
  const { instance } = ctx.server;
  const source = t.legacy ? await read(t.path) : t.items;
  const rows = interfaceRows(source, instance, t.profile);
  check(rows.length === t.items.length && rows.length >= 2 && rows.length <= 3 &&
    rows.every((row, i) => row.id === t.items[i].id), "Interface inventory changed or contains additional interfaces.");
  const details = await Promise.all(rows.map(async row => {
    const result = await read(t.path + "/" + positive(row.id));
    check(result.id === row.id && !result.active && (result.linode_id == null || result.linode_id === instance) &&
      (result.config_id == null || result.config_id === t.profile), "The provider could not verify this inactive interface.");
    return result;
  }));
  const publicNic = details[0];
  const publicId = positive(publicNic.id);
  check(t.legacy ? publicNic.purpose === "public" : !!publicNic.public, "The public adapter must remain in slot one.");
  check(Array.isArray(ctx.vm.ipv4) && ctx.vm.ipv4.includes(ctx.server.ip), "Could not confirm the primary public address.");
  const vpc = details.find(row => row.id === Number(link.provider_ref));
  check(vpc && vpc !== publicNic && matchesLink("vpc_link", vpc, link.meta) &&
    (vpc.firewall_id ?? null) === link.meta.firewall, "The VPC interface, route or firewall assignment changed.");
  const policy = savedVpcPolicy(link.meta);
  if (policy) await verifyVpcPolicy(ctx, policy, positive(vpc.id));
  const extra = details.find(row => row !== publicNic && row !== vpc);
  const vlanLink = ctx.items.find(item => item.kind === "vlan");
  check(extra ? vlanLink?.state === "active" && Number(vlanLink.provider_ref) === extra.id &&
    vlanLink.meta.profile === t.profile && matchesLink("vlan", extra, vlanLink.meta) : !vlanLink,
    "A secondary adapter does not match the managed VLAN.");
  const subnet = "10.89." + prefix[1] + ".";
  const address = secondaryAddress(vpc, t.legacy);
  const host = address.slice(subnet.length);
  check(address.startsWith(subnet) && /^\d{1,3}$/.test(host) && Number(host) >= 2 && Number(host) <= 253,
    "The VPC address no longer matches the managed subnet.");
  const settings = t.legacy ? null : raw((await read(t.path + "/settings")).default_route);
  check(!settings || settings.ipv6_interface_id == null || settings.ipv6_interface_id === publicId,
    "The IPv6 default route is not on the public interface. Operator review is required.");
  const preferred = t.legacy ? publicNic.primary === true : settings?.ipv4_interface_id === publicId;
  const order = details.map(row => positive(row.id));
  const first = details[1] === vpc ? "vpc" as const : "vlan" as const;
  const canPin = t.legacy
    ? publicNic.primary === false && !details.some(d => d.primary)
    : settings?.ipv4_interface_id === null && Array.isArray(settings.ipv4_eligible_interface_ids) &&
      settings.ipv4_eligible_interface_ids.includes(publicId) &&
      objects(raw(raw(publicNic.public).ipv4).addresses).some(a => a.address === ctx.server.ip && a.primary === true);
  return {
    ...t, items: details, preferred, publicId, vpcId: positive(vpc.id), subnet, address, order, first,
    ipv6Route: settings?.ipv6_interface_id, vlanLink,
    pinReason: preferred ? "The public interface is already preferred." : !canPin
      ? "The default route belongs to another interface or public routing is ineligible." : null,
    orderReason: !t.legacy ? "Instance interfaces have a fixed creation order." : !vlanLink
      ? "Reordering requires both a managed VPC and VLAN." : !ctx.grants.vlan || ctx.grants.vlan.group !== vlanLink.meta.group
        ? "The VLAN allowance must match its original group." : null,
  };
}

function unavailable(message: string) {
  return { reason: message, pinReason: message, orderReason: message, address: null, first: null };
}

export async function editOptions(ctx: Context, network?: Item) {
  const link = ctx.items.find(r => r.kind === "vpc_link");
  if (!link) return null;
  if (!ctx.grants.vpc) return unavailable("This VM has no current VPC allowance.");
  if (!network || link.state !== "active" || ctx.items.some(r => r.state !== "active")) return unavailable("A network operation needs review.");
  if (ctx.server.status !== "stopped" || ctx.vm.status !== "offline") return unavailable("Stop the VM before editing its private interfaces.");
  try {
    const view = await verified(ctx, link, network);
    const route = view.preferred || view.legacy;
    return { address: view.address, first: view.first, pinReason: view.pinReason,
      reason: route ? null : "Confirm the public default route first.", orderReason: view.orderReason };
  } catch (e) {
    return unavailable(e instanceof NetworkError ? e.message : "Could not verify the private interface topology.");
  }
}

// The caller holds the lease on this VM and on the VPC's owning VM. Bind the
// operation to the current revision of the managed secondary, never a raw ID.
export async function planNetworkEdit(ctx: Context, network: Item, cmd: Change & Selection): Promise<Plan> {
  const link = owned(ctx, "vpc_link", cmd);
  allowance(ctx, "vpc");
  const view = await verified(ctx, link, network);
  let method: Plan["method"] = "PUT";
  let path = view.path;
  let body: Raw;
  let order = view.order;
  let address = view.address;
  if (cmd.action === "prefer_public") {
    check(view.pinReason === null, view.pinReason ?? "Route changes are not supported.");
    path += view.legacy ? "/" + view.publicId : "/settings";
    body = view.legacy ? { primary: true } : { default_route: {
      ipv4_interface_id: view.publicId,
      ...(view.ipv6Route === view.publicId && { ipv6_interface_id: view.publicId }),
    } };
  } else {
    publicRoute(view);
    check(view.preferred || view.legacy, "Confirm the public default route first.");
    if (cmd.action === "order_private") {
      check(view.orderReason === null && view.order.length === 3, view.orderReason ?? "Expected two managed secondary interfaces.");
      check(view.first !== cmd.first, "The selected order is already in use.");
      const row = owned(ctx, "vlan", { key: cmd.vlanKey, revision: cmd.vlanRevision });
      check(row.meta.label === await vlan(ctx, allowance(ctx, "vlan").group), "The VLAN group changed.");
      order = [view.publicId, view.order[2], view.order[1]];
      method = "POST";
      path += "/order";
      body = { ids: order };
    } else {
      check(cmd.current === view.address, "The current VPC address has changed. Refresh before retrying.");
      address = view.subnet + cmd.host;
      check(address !== view.address, "Choose a different host number.");
      path += "/" + view.vpcId;
      body = view.legacy ? { ipv4: { vpc: address } } :
        { vpc: { ipv4: { addresses: [{ address, primary: true }] } } };
    }
  }

  return {
    kind: "vpc_link", previous: link, method, path, body, meta: link.meta,
    async verify() {
      const t = await topology(ctx);
      check(t.profile === view.profile && t.items.length === order.length &&
        t.items.every((i, index) => i.id === order[index]), "Unexpected interface order after the change.");
      publicRoute(t);
      const current = await read(t.path + "/" + view.vpcId);
      check(current.id === view.vpcId && matchesLink("vpc_link", current, link.meta) &&
        (current.firewall_id ?? null) === link.meta.firewall && secondaryAddress(current, t.legacy) === address,
      "The updated private address could not be verified.");
      const policy = savedVpcPolicy(link.meta);
      if (policy) await verifyVpcPolicy(ctx, policy, view.vpcId);
      if (t.legacy) {
        check(cmd.action !== "prefer_public" || t.items[0].primary === true, "Preferred adapter not confirmed.");
      } else {
        const routes = raw((await read(t.path + "/settings")).default_route);
        check(routes.ipv4_interface_id === view.publicId && routes.ipv6_interface_id === view.ipv6Route,
          "Default routes could not be verified.");
      }
      return { reference: String(view.vpcId), meta: { ...link.meta, address } };
    },
  };
}
