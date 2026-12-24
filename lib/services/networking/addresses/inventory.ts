import type { SupabaseClient } from "@supabase/supabase-js";
import { isIPv4, isIPv6 } from "node:net";
import { readInstanceNetwork } from "@/lib/services/compute/providers/linode/network";
import { registry, type Context, type Item, check } from "@/lib/services/compute/providers/linode/network-registry";
import { addressKinds, type AddressKind } from "./schema";

type Server = { id: number; name: string; status: string; location: string; linode_id: number; ip: string | null };
type Saved = Pick<Item, "id" | "kind" | "server_id" | "instance_id" | "region" | "provider_ref" | "state" | "updated_at">;

export function safeAddress(value: unknown): string | null {
  if (typeof value !== "string" || value.includes("%")) return null;
  const [ip, mask, extra] = value.split("/");
  if (extra !== undefined) return null;
  if (mask === undefined) return isIPv4(ip) || isIPv6(ip) ? ip : null;
  return isIPv6(ip) && ["56", "64"].includes(mask) ? value : null;
}

export function addressRecord(item: Saved) {
  return {
    key: item.id, revision: item.updated_at, kind: item.kind as AddressKind,
    state: item.state, address: item.state === "active" ? safeAddress(item.provider_ref) : null,
  };
}

// The organization-wide provider inventory contains other tenants' addresses.
// Only list this user's local VMs and the corresponding registered products.
export async function addressIndex(db: SupabaseClient, user: string) {
  const { data, error, count } = await db.from("servers")
    .select("id,name,status,location,linode_id,ip", { count: "exact" })
    .eq("owner_id", user).eq("provider", "linode").is("billing_end", null)
    .is("customer_delete_started_at", null).in("status", ["running","stopped","provisioning","suspended","active"])
    .order("name").order("id").limit(500);
  check(!error && data && data.length === count, "Unable to confirm the full list of servers.");
  const machines = (data as Server[]).filter(row => Number.isSafeInteger(row.linode_id) && row.linode_id > 0);
  if (!machines.length) return { machines: [] };
  const ids = machines.map(m => m.id);
  const [resources, grants] = await Promise.all([
    db.from(registry).select("id,kind,server_id,instance_id,region,state,provider_ref,updated_at", { count: "exact" })
      .eq("owner_id", user).in("server_id", ids).in("kind", [...addressKinds]).neq("state", "removed"),
    db.from("compute_vm_network_allowances").select("server_id,kind", { count: "exact" })
      .eq("owner_id", user).eq("included", true).in("server_id", ids).in("kind", [...addressKinds]),
  ]);
  check(!resources.error && resources.data && resources.count === resources.data.length &&
    !grants.error && grants.data && grants.count === grants.data.length, "Address management inventory unavailable.");
  const items = resources.data as Saved[];
  const included = grants.data as { server_id: number; kind: AddressKind }[];
  return { machines: machines.map(server => ({
    id: server.id, name: server.name, status: server.status, region: server.location, primary: safeAddress(server.ip),
    included: included.filter(g => g.server_id === server.id).map(g => g.kind),
    resources: items.filter(row => row.server_id === server.id && row.region === server.location &&
      Number(row.instance_id) === Number(server.linode_id)).map(addressRecord),
  })) };
}

export async function addressDetail(ctx: Context) {
  const { server, vm, grants } = ctx;
  const live = await readInstanceNetwork(server.instance);
  const managed = ctx.items.filter(item => (addressKinds as readonly string[]).includes(item.kind));
  const prefix = grants.ipv6_range?.prefix;
  const allowed = addressKinds.filter(kind => Boolean(grants[kind]) &&
    (kind !== "ipv4_share" || grants.ipv4_share?.failover_ready === true) &&
    (kind !== "ipv6_range" || prefix === 56 || prefix === 64));
  return {
    id: server.id, name: server.name, region: server.region, status: server.status, primary: safeAddress(server.ip),
    stopped: server.status === "stopped" && vm.status === "offline",
    legacy: vm.interface_generation === "legacy_config",
    pending: ctx.items.some(item => item.state !== "active"), included: allowed,
    prefix: prefix === 56 || prefix === 64 ? prefix : null, ...live,
    resources: managed.map(item => ({...addressRecord(item), attached: item.kind !== "reserved_ipv4" || item.meta.attached === true })),
  };
}

export type AddressInventory = Awaited<ReturnType<typeof addressIndex>>;
export type AddressDetail = Awaited<ReturnType<typeof addressDetail>>;
