import { cidr as subnetCidr, matchVpc, pool, providerLabel } from "@/lib/services/networking/networks/shape";
import { createHash } from "node:crypto";
import { z } from "zod";
import { LinodeClient } from "@/lib/services/linode/client";
import { allowance, check, list, objects, owned, positive, raw, read, registry, resourceName } from "./network-registry";
import type { Context, Item, Plan, Raw } from "./network-registry";
import { savedVpcPolicy, verifyVpcPolicy, vpcPolicy, vpcPreflight } from "./network-vpc-firewall";

type Selection = { key: string; revision: string };

export async function topology(ctx: Context) {
  if (ctx.vm.interface_generation === "legacy_config") {
    const profiles = await list(ctx.path + "/configs");
    check(profiles.length === 1, "Automatic changes require a single boot profile.");
    const profile = profiles[0];
    const id = positive(profile.id);
    return { legacy: true, profile: id, path: ctx.path + "/configs/" + id + "/interfaces", items: objects(profile.interfaces) };
  }
  check(ctx.vm.interface_generation === "linode", "This server does not support managed interfaces.");
  const path = ctx.path + "/interfaces";
  return { legacy: false, profile: null, path, items: objects((await read(path)).interfaces) };
}

export function publicRoute(t: Awaited<ReturnType<typeof topology>>) {
  const primary = t.items.filter(row => t.legacy ? row.purpose === "public" : row.public);
  check(primary.length === 1 && (t.legacy
    ? primary[0].primary === true || (t.items[0] === primary[0] && !t.items.some(r => r.primary === true))
    : raw(primary[0].default_route).ipv4 === true),
  "A confirmed public primary interface is required. No route changes were made.");
}

export async function peers(ctx: Context, kind: "vlan" | "vpc" | "vpc_link") {
  const { data, count, error } = await ctx.db.from(registry).select("*", { count: "exact" })
    .eq("owner_id", ctx.server.owner).eq("region", ctx.server.region).eq("kind", kind).neq("state", "removed");
  check(!error && data && count === data.length, "Could not verify network membership.");
  return data as Item[];
}

function empty(value: unknown) {
  return value == null || (Array.isArray(value) && !value.length);
}

export async function verifyVpc(ctx: Context, network: Item, target?: { key: string } | { id: number }) {
  check(network.kind === "vpc" && network.state === "active" &&
    network.owner_id === ctx.server.owner && network.region === ctx.server.region,
  "This network is not available.");
  const id = positive(Number(network.provider_ref));
  const vpc = await read("/vpcs/" + id);
  const links = await peers(ctx, "vpc_link");
  const inventory = matchVpc(vpc, network, links);
  const segment = target
    ? inventory.find(entry => "key" in target ? entry.key === target.key : entry.id === target.id)
    : inventory[0];
  check(segment, "The selected subnet is unavailable.");
  return { net: segment.net, segment, links, inventory, vpc };
}

export async function planVpc(ctx: Context, key: string, block: number | null, release?: Selection,
  options?: { label?: string; pool?: boolean }): Promise<Plan> {
  if (release) {
    const network = owned(ctx, "vpc", release);
    const { links, inventory } = await verifyVpc(ctx, network);
    check(inventory.length === 1, "Remove the additional subnets first.");
    check(!links.length, "Detach the network from every VM first.");
    return {
      kind: "vpc", method: "DELETE", previous: network, remove: true,
      path: "/vpcs/" + network.provider_ref, meta: network.meta,
      async verify() {
        const absent = await read("/vpcs/" + network.provider_ref)
          .then(() => false, (error: { code?: string }) => error?.code === "NOT_FOUND");
        check(absent, "VPC removal is not confirmed.");
        return { reference: network.provider_ref! };
      },
    };
  }
  allowance(ctx, "vpc");
  check(!(await peers(ctx, "vpc")).length, "This region already has a managed VPC.");
  check(block != null && Number.isInteger(block) && block >= 0 && block <= 255, "Choose a valid subnet block.");
  const cidr = subnetCidr(block);
  const label = resourceName(key);
  const meta = { cidr, ...(options?.label && { name: options.label }), ...(options?.pool && { pool }) };
  return {
    kind: "vpc", method: "POST", path: "/vpcs", meta,
    body: { label: providerLabel(key, options?.label), region: ctx.server.region, vpc_type: "regular",
      ipv4: [{ range: options?.pool ? pool : cidr }], subnets: [{ label, ipv4: cidr }] },
    async verify(response) {
      const id = positive(response.id);
      const saved = { ...meta, subnet: positive(objects(response.subnets)[0]?.id) };
      matchVpc(response, {
        id: key, owner_id: ctx.server.owner, region: ctx.server.region, kind: "vpc", state: "active",
        provider_ref: String(id), meta: saved, server_id: ctx.server.id, instance_id: ctx.server.instance, updated_at: "",
      }, []);
      return { reference: String(id), meta: saved };
    },
  };
}

// Labels come from an operator-included network group. Never permit a customer
// to choose an existing account VLAN by name.
export async function vlan(ctx: Context, group: unknown) {
  const selected = z.string().uuid().safeParse(group);
  check(selected.success, "An included VLAN group is required.");
  const digest = createHash("sha256").update(JSON.stringify([ctx.server.owner, ctx.server.region, selected.data])).digest("hex");
  const label = resourceName(digest);
  const known = (await peers(ctx, "vlan")).filter(r => r.meta.label === label);
  const response = await LinodeClient.request<Raw>("GET", "/networking/vlans?page_size=100", undefined, {
    retry: false, timeout: 7000, headers: { "X-Filter": JSON.stringify({ label, region: ctx.server.region }) },
  });
  const matches = objects(response.data);
  check(response.results === matches.length && matches.length <= 1, "Cannot verify the VLAN group.");
  if (!matches.length) check(!known.length, "This VLAN requires review.");
  else {
    const existing = matches[0];
    const members = existing.linodes;
    check(existing.label === label && existing.region === ctx.server.region && Array.isArray(members) &&
      members.length > 0 && members.length === known.length &&
      known.every(r => r.state === "active" && members.includes(r.instance_id)),
    "This VLAN has unverified assignments.");
  }
  return label;
}

export function matchesLink(kind: "vlan" | "vpc_link", row: Raw, meta: Raw) {
  if (row.primary || (row.default_route && Object.values(raw(row.default_route)).some(Boolean))) return false;
  if (kind === "vlan") {
    const vlan = row.purpose === "vlan" ? row : raw(row.vlan);
    return (vlan.vlan_label ?? vlan.label) === meta.label && vlan.ipam_address === meta.ip;
  }
  const vpc = row.purpose === "vpc" ? row : raw(row.vpc);
  return vpc.vpc_id === meta.vpc && vpc.subnet_id === meta.subnet;
}

export async function planLink(ctx: Context, kind: "vlan" | "vpc_link", host: number | null,
  network?: Item, release?: Selection, subnetKey?: string): Promise<Plan> {
  const t = await topology(ctx);
  publicRoute(t);
  const previous = release ? owned(ctx, kind, release) : undefined;
  const provision = previous ? null : allowance(ctx, kind);
  const modernVpc = kind === "vpc_link" && !t.legacy;
  const policy = !modernVpc ? null : previous ? savedVpcPolicy(previous.meta) : vpcPolicy(provision!);
  const meta: Raw = { profile: t.profile };
  let body: Raw;
  if (kind === "vpc_link") {
    check(network && network.state === "active" && network.owner_id === ctx.server.owner &&
      network.region === ctx.server.region && (!previous || network.id === previous.meta.network),
    "Create a VPC in this region first.");
    const target = previous ? { id: positive(previous.meta.subnet) } : { key: subnetKey ?? network.id };
    const { net } = await verifyVpc(ctx, network, target);
    meta.subnet = positive(net.id);
    meta.network = network.id;
    meta.vpc = positive(Number(network.provider_ref));
    meta.cidr = net.ipv4;
    body = t.legacy
      ? { purpose: "vpc", subnet_id: net.id, primary: false }
      : { vpc: { subnet_id: net.id, ipv4: { addresses: [{ address: "auto", primary: true }] } }, default_route: { ipv4: false } };
    if (policy) {
      meta.firewall_binding = policy.firewall_binding;
      meta.firewall = policy.firewall_id;
      body.firewall_id = policy.firewall_id;
    }
  } else {
    meta.group = previous?.meta.group ?? provision?.group;
    meta.label = await vlan(ctx, meta.group);
    meta.ip = previous?.meta.ip ?? `172.27.0.${host}/24`;
    body = t.legacy
      ? { purpose: "vlan", label: meta.label, ipam_address: meta.ip, primary: false }
      : { vlan: { vlan_label: meta.label, ipam_address: meta.ip } };
  }
  if (previous) {
    const iface = t.items.find(i => i.id === Number(previous.provider_ref));
    check(iface && !iface.active && t.profile === previous.meta.profile &&
      (iface.firewall_id ?? null) === previous.meta.firewall && matchesLink(kind, iface, meta),
    "Cannot verify this secondary interface. No changes were made.");
    const interfaceId = positive(iface.id);
    if (policy) await verifyVpcPolicy(ctx, policy, interfaceId);
    return {
      kind, method: "DELETE", previous, remove: true, path: t.path + "/" + interfaceId, meta: previous.meta,
      preflight: policy ? () => vpcPreflight(ctx, policy, interfaceId) : undefined,
      async verify() {
        const after = await topology(ctx);
        publicRoute(after);
        check(!after.items.some(i => i.id === iface.id), "Interface removal is not confirmed.");
        if (policy) await verifyVpcPolicy(ctx, policy, null);
        return { reference: String(iface.id) };
      },
    };
  }
  check(t.items.length < 3 && !ctx.items.some(i => i.kind === "firewall"), "Check interface limits and dedicated firewall assignments.");
  check(!t.items.some(i => i.purpose === (kind === "vlan" ? "vlan" : "vpc") ||
    (kind === "vlan" ? !!i.vlan : !!i.vpc)), "This type of interface is already attached.");
  if (policy) await verifyVpcPolicy(ctx, policy, null);
  return {
    kind, method: "POST", path: t.path, body, meta,
    preflight: policy ? () => vpcPreflight(ctx, policy, null) : undefined,
    async verify(response) {
      const assigned = positive(response.id);
      const after = await topology(ctx);
      publicRoute(after);
      const linked = after.items.find(i => i.id === assigned);
      check(linked && matchesLink(kind, linked, meta), "Cannot confirm this interface.");
      if (modernVpc) {
        const applied = positive(linked.firewall_id);
        check((!policy || policy.firewall_id === applied) &&
          (response.firewall_id === undefined || response.firewall_id === applied) &&
          (linked.linode_id == null || linked.linode_id === ctx.server.instance),
        "The protected VPC interface could not be confirmed.");
        if (policy) await verifyVpcPolicy(ctx, policy, assigned);
      }
      return { reference: String(assigned), meta: { ...meta, firewall: linked.firewall_id ?? null } };
    },
  };
}

export async function ips(ctx: Context) {
  const ipv4 = raw((await read(ctx.path + "/ips")).ipv4);
  const primary = objects(ipv4.public);
  const priv = objects(ipv4.private);
  check(primary.some(ip => ip.address === ctx.server.ip && ip.linode_id === ctx.server.instance && ip.public === true),
    "The saved public IP does not match the server. Contact support.");
  return { primary, priv, ipv4 };
}

export async function migrationPreview(ctx: Context) {
  allowance(ctx, "upgrade");
  check(ctx.vm.interface_generation === "legacy_config" && !ctx.items.length,
    "Upgrade requires a legacy VM without managed network resources.");
  const [t, inventory, firewalls, balancers] = await Promise.all([
    topology(ctx), ips(ctx), list(ctx.path + "/firewalls"), list(ctx.path + "/nodebalancers"),
  ]);
  check(t.profile && t.items.length <= 1 && t.items.every(i => i.purpose === "public") &&
    inventory.primary.length === 1 && !inventory.priv.length && empty(inventory.ipv4.shared) &&
    empty(inventory.ipv4.vpc) && empty(inventory.ipv4.reserved) && !firewalls.length && !balancers.length,
  "Automatic upgrade requires one public profile with no other addresses, firewall or load balancer.");
  const path = ctx.path + "/upgrade-interfaces";
  const result = await LinodeClient.request<Raw>("POST", path, { config_id: t.profile, dry_run: true },
    { retry: false, timeout: 9000 });
  const adapters = objects(result.interfaces);
  check(result.dry_run === true && result.config_id === t.profile && adapters.length === 1 &&
    raw(adapters[0].default_route).ipv4 === true &&
    objects(raw(raw(adapters[0].public).ipv4).addresses).some(ip => ip.address === ctx.server.ip),
    "The upgrade preview does not preserve public access.");
  const token = createHash("sha256").update(JSON.stringify([ctx.server.id, ctx.server.instance, t.profile, ctx.server.ip,
    adapters[0].public, adapters[0].default_route])).digest("hex");
  return { token, path, profile: t.profile };
}

export async function planUpgrade(ctx: Context, token: string): Promise<Plan> {
  const preview = await migrationPreview(ctx);
  check(preview.token === token, "The configuration changed. Preview again.");
  return {
    kind: "upgrade", method: "POST", path: preview.path, body: { config_id: preview.profile, dry_run: false },
    meta: { profile: preview.profile }, remove: true,
    async verify(response) {
      check(response.dry_run === false && (await read(ctx.path)).interface_generation === "linode", "Upgrade is not confirmed.");
      const after = await topology({ ...ctx, vm: { ...ctx.vm, interface_generation: "linode" } });
      publicRoute(after);
      await ips(ctx);
      return { reference: "upgraded" };
    },
  };
}
