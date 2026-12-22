import { isIP } from "node:net";
import { LinodeClient } from "@/lib/services/linode/client";

type Address = {
  address?: string;
  address_range?: string;
  range?: string;
  prefix?: number;
  gateway?: string | null;
  rdns?: string | null;
  linode_id?: number;
  active?: boolean;
};

type InstanceIPs = {
  ipv4?: { public?: Address[]; private?: Address[]; vpc?: Address[] };
  ipv6?: { slaac?: Address | null; link_local?: Address | null; global?: Address[] };
};

export type NetworkAddress = {
  scope: "public" | "private" | "vpc" | "link-local" | "routed";
  family: "IPv4" | "IPv6";
  address: string;
  prefix: number | null;
  gateway: string | null;
  reverse_dns: string | null;
};

export type InstanceNetwork = {
  observed_at: string;
  addresses: NetworkAddress[] | null;
  transfer_used_bytes: number | null;
};

// One provider account serves many customers. Never serialize assignment metadata,
// shared or unassigned IPs, or other profiles' inactive VPC addresses.
export function instanceAddresses(ips: InstanceIPs, id: number): NetworkAddress[] | null {
  if (!ips?.ipv4 && !ips?.ipv6) return null;
  const addresses: NetworkAddress[] = [];
  function add(row: Address | null | undefined, scope: NetworkAddress["scope"], version: 4 | 6) {
    if (!row || row.active === false || (row.linode_id != null && row.linode_id !== id)) return;
    const raw = row.address || row.address_range || row.range;
    if (typeof raw !== "string") return;
    const [address, mask] = raw.split("/");
    if (isIP(address) !== version) return;
    const prefix = row.prefix ?? (mask ? Number(mask) : null);
    const rdns = row.rdns?.trim();
    addresses.push({
      scope, family: version === 4 ? "IPv4" : "IPv6", address,
      prefix: prefix != null && Number.isInteger(prefix) && prefix >= 0 && prefix <= (version === 4 ? 32 : 128)
        ? prefix : null,
      gateway: row.gateway && isIP(row.gateway) === version ? row.gateway : null,
      reverse_dns: rdns && !/\.(linodeusercontent\.com|linode\.com)\.?$/i.test(rdns) ? rdns : null,
    });
  }
  for (const row of ips.ipv4?.public ?? []) add(row, "public", 4);
  add(ips.ipv6?.slaac, "public", 6);
  for (const row of ips.ipv4?.private ?? []) add(row, "private", 4);
  for (const row of ips.ipv4?.vpc ?? []) add(row, "vpc", 4);
  for (const row of ips.ipv6?.global ?? []) add(row, "routed", 6);
  add(ips.ipv6?.link_local, "link-local", 6);
  return addresses;
}

export async function readInstanceNetwork(id: number): Promise<InstanceNetwork> {
  const path = `/linode/instances/${id}`;
  // Transfer can require a separate permission. Its absence must not blank
  // the address list. 'quota' and 'billable' refer to the platform pool.
  const [ips, transfer] = await Promise.allSettled([
    LinodeClient.get<InstanceIPs>(`${path}/ips`, { timeout: 5000 }).then(data => instanceAddresses(data, id)),
    LinodeClient.get<{ used: number }>(`${path}/transfer`, { timeout: 5000 }),
  ]);
  const used = transfer.status === "fulfilled" ? transfer.value?.used : null;
  return {
    observed_at: new Date().toISOString(),
    addresses: ips.status === "fulfilled" ? ips.value : null,
    transfer_used_bytes: used != null && Number.isSafeInteger(used) && used >= 0 ? used : null,
  };
}
