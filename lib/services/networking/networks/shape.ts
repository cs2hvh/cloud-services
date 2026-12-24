import { z } from "zod";
import { check, objects, positive, resourceName } from "@/lib/services/compute/providers/linode/network-registry";
import type { Item, Raw } from "@/lib/services/compute/providers/linode/network-registry";

export const pool = "10.89.0.0/16";
export const alias = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,30}[A-Za-z0-9]$/);
export const block = z.number().int().min(0).max(255);
const subnetBlock = z.string().refine(text => {
  const octet = Number(text.split(".")[2]);
  return block.safeParse(octet).success && text === cidr(octet);
});

export const cidr = (octet: number) => `10.89.${octet}.0/24`;
export const providerLabel = (key: string, label?: string) => resourceName(key) + (label ? "-" + label : "");

const subnetRecord = z.object({
  key: z.string().uuid(), id: z.number().int().positive().safe(), cidr: subnetBlock, name: alias,
});
const layout = z.object({
  subnet: z.number().int().positive().safe(), cidr: subnetBlock,
  pool: z.literal(pool).optional(), name: alias.optional(), primaryName: alias.optional(),
  children: z.array(subnetRecord).max(255).default([]),
});

export function segments(key: string, meta: Raw) {
  const parsed = layout.safeParse(meta);
  check(parsed.success, "The registered subnet layout needs review.");
  const saved = parsed.data;
  check(!saved.children.length || saved.pool === pool, "The registered address pool needs review.");
  const entries = [
    { key, id: saved.subnet, cidr: saved.cidr, name: saved.primaryName },
    ...saved.children,
  ];
  for (const field of ["key", "id", "cidr"] as const) {
    check(new Set(entries.map(row => row[field])).size === entries.length, "The registered subnets conflict.");
  }
  return entries;
}

// The customer sees local keys, never an upstream subnet ID, label or account tag.
export function projectVpc(record: Item) {
  return {
    key: record.id, revision: record.updated_at, cidr: String(record.meta.cidr), serverId: record.server_id,
    label: String(record.meta.name ?? "Regional VPC"), pool: String(record.meta.pool ?? record.meta.cidr),
    subnets: segments(record.id, record.meta).map((row, i) => ({
      key: row.key, label: row.name ?? "Primary", cidr: row.cidr, primary: i === 0,
    })),
  };
}

const empty = (value: unknown) => value == null || (Array.isArray(value) && !value.length);

// Only a complete, exact match authorizes changes. A provider-created extra
// subnet or a foreign attachment must block even a seemingly unrelated edit.
export function matchVpc(vpc: Raw, network: Item, links: Item[]) {
  const expected = segments(network.id, network.meta);
  const observed = objects(vpc.subnets);
  const id = positive(Number(network.provider_ref));
  check(vpc.id === id && vpc.region === network.region &&
    vpc.label === providerLabel(network.id, network.meta.name as string | undefined) &&
    vpc.vpc_type !== "rdma" && empty(vpc.ipv6) && observed.length === expected.length,
  "The VPC or its subnet has external changes. Contact support.");
  if (network.meta.pool || vpc.ipv4 != null) {
    const ranges = objects(vpc.ipv4);
    check(ranges.length === 1 && ranges[0].range === (network.meta.pool ?? network.meta.cidr),
      "The VPC address pool has external changes.");
  }
  const registered = new Set<number>();
  for (const link of links) {
    check(link.state === "active" && link.owner_id === network.owner_id && link.region === network.region &&
      link.meta.network === network.id && link.meta.vpc === id && !registered.has(link.instance_id) &&
      expected.some(net => net.id === link.meta.subnet && net.cidr === link.meta.cidr),
    "VPC assignments could not be verified.");
    registered.add(link.instance_id);
  }
  return expected.map(segment => {
    const net = observed.find(n => n.id === segment.id);
    check(net && net.label === providerLabel(segment.key, segment.name) && net.ipv4 === segment.cidr &&
      !net.natgateway && !net.nat_gateway && empty(net.nodebalancers) && empty(net.databases) &&
      empty(net.ipv6) && net.vpc_type !== "rdma", "The VPC or its subnet has external changes. Contact support.");
    const members = links.filter(row => row.meta.subnet === segment.id);
    const machines = objects(net.linodes);
    check(machines.length === members.length && members.every(link => machines.some(machine => {
      if (machine.id !== link.instance_id) return false;
      const adapters = objects(machine.interfaces);
      return adapters.length === 1 && adapters[0].id === positive(Number(link.provider_ref));
    })), "VPC assignments could not be verified.");
    return { ...segment, net, members };
  });
}
