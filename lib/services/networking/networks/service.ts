import { createHash } from "node:crypto";
import { isIPv4 } from "node:net";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createWorkerClient } from "@/lib/supabase/server";
import { machine, manageNetworks } from "@/lib/services/compute/providers/linode/network-handler";
import { peers, publicRoute, topology, verifyVpc, vlan } from "@/lib/services/compute/providers/linode/network-links";
import { vpcPolicy, verifyVpcPolicy } from "@/lib/services/compute/providers/linode/network-vpc-firewall";
import { check, context, NetworkError, raw, read, registry } from "@/lib/services/compute/providers/linode/network-registry";
import type { Item, Raw } from "@/lib/services/compute/providers/linode/network-registry";
import { readInterfaces } from "@/lib/services/compute/providers/linode/interfaces";
import { editOptions } from "@/lib/services/compute/providers/linode/network-updates";
import { projectVpc, segments } from "./shape";

const headers = { "Cache-Control": "private, no-store" };
const reply = (data: unknown) => Response.json({ data }, { headers });
const reject = (status: number, message: string) => Response.json({ message }, { status, headers });
const kinds = ["vpc", "vpc_link", "vlan"];
const products = ["vpc", "vlan", "upgrade"];
const id = z.string().uuid();

type Host = {
  id: number; name: string; location: string; region_name: string | null; linode_id: number;
  status: string; ip: string | null; customer_delete_started_at: string | null;
};
type Grant = { server_id: number; kind: string; config: Raw };

function groupCode(owner: string, region: string, group: unknown) {
  if (!id.safeParse(group).success) return null;
  // This is a display fingerprint only, never an addressable provider label.
  return createHash("sha256").update(JSON.stringify(["display", owner, region, group])).digest("hex").slice(0, 10);
}

function ipam(value: unknown) {
  return typeof value === "string" && value.endsWith("/24") && isIPv4(value.slice(0, -3)) ? value : null;
}

// This list uses local, owner-scoped rows only. Live reads are limited to the
// VM the customer selects. Neither path lists other accounts' resources.
async function inventory(db: SupabaseClient, owner: string) {
  const [machines, resources, grants] = await Promise.all([
    db.from("servers").select("id,name,location,region_name:details->linode->>region_label,linode_id,status,ip,customer_delete_started_at",
      { count: "exact" }).eq("owner_id", owner).eq("provider", "linode").is("billing_end", null)
      .not("linode_id", "is", null).order("id"),
    db.from(registry).select("id,server_id,owner_id,instance_id,region,kind,state,meta,updated_at", { count: "exact" })
      .eq("owner_id", owner).in("kind", kinds).neq("state", "removed"),
    db.from("compute_vm_network_allowances").select("server_id,kind,config", { count: "exact" })
      .eq("owner_id", owner).eq("included", true).in("kind", products),
  ]);
  for (const read of [machines, resources, grants]) {
    if (read.error || !read.data || read.data.length !== read.count) {
      throw new NetworkError(503, "The network inventory is incomplete. Refresh or contact support.");
    }
  }
  const hosts = machines.data as unknown as Host[];
  const entries = resources.data as unknown as Item[];
  const entitlements = grants.data as Grant[];
  const records = entries.filter(row => kinds.includes(row.kind) && row.owner_id === owner &&
    hosts.some(host => host.id === row.server_id && host.location === row.region &&
      Number(host.linode_id) === Number(row.instance_id)));
  const parents = records.filter(row => row.kind === "vpc" && row.state === "active");
  const networks = parents.map(row => ({ ...projectVpc(row), region: row.region }));
  const servers = hosts.map(host => {
    const recordsForVm = records.filter(row => row.server_id === host.id);
    const eligible = entitlements.filter(g => g.server_id === host.id);
    const tag = groupCode(owner, host.location, eligible.find(g => g.kind === "vlan")?.config?.group);
    const adapter = recordsForVm.find(row => row.kind === "vpc_link");
    const parent = parents.find(row => row.region === host.location && row.id === adapter?.meta.network);
    const subnet = parent && segments(parent.id, parent.meta).find(n => n.id === adapter?.meta.subnet);
    const segment = recordsForVm.find(row => row.kind === "vlan");
    return {
      id: host.id, name: host.name, region: host.location, regionName: host.region_name || host.location,
      primary: host.ip, status: host.status,
      eligible: eligible.filter(g => products.includes(g.kind) && (g.kind !== "vlan" || tag)).map(g => g.kind),
      vlanGroup: tag,
      vpc: adapter ? { state: adapter.state, key: parent?.id ?? null, subnet: subnet?.key ?? null, cidr: subnet?.cidr ?? null } : null,
      vlan: segment ? { state: segment.state, group: groupCode(owner, host.location, segment.meta.group), address: ipam(segment.meta.ip) } : null,
      pending: !!host.customer_delete_started_at || recordsForVm.some(row => row.state !== "active") ||
        (!!adapter && !subnet) || entries.some(row => row.server_id === host.id && !records.includes(row)),
    };
  });
  return { servers, networks, incomplete: records.length !== entries.length, observedAt: new Date().toISOString() };
}

export type PrivateInventory = Awaited<ReturnType<typeof inventory>>;

function explanation(error: unknown) {
  return error instanceof NetworkError ? error.message : "Live network data could not be verified.";
}

async function detail(db: SupabaseClient, serverId: number, owner: string) {
  const server = await machine(db, serverId, owner);
  const ctx = await context(db, server);
  const [networks, adapters] = await Promise.all([
    peers(ctx, "vpc"),
    // Creation time is not available on this projection. Exclude historical
    // revisions here; the VM-specific inventory has the full lifetime guard.
    readInterfaces(server.instance, owner, new Date().toISOString()).catch(() => null),
  ]);
  const network = networks[0];
  check(networks.length <= 1, "The regional VPC requires operator review.");
  const vpc = network?.state === "active" ? network : undefined;
  const access = server.status === "stopped" && ctx.vm.status === "offline";
  const blocked = ctx.items.some(i => i.state !== "active");
  const attached = ctx.items.find(row => row.kind === "vpc_link");
  const segment = ctx.items.find(row => row.kind === "vlan");
  const policy = ctx.grants.vpc;
  const isLegacy = ctx.vm.interface_generation === "legacy_config";
  const vpcFirewall = isLegacy ? "legacy" as const
    : attached ? (attached.meta.firewall_binding ? "dedicated" as const : "default" as const)
    : policy && "firewall_id" in policy ? "dedicated" as const : "default" as const;
  const adapterState = async () => {
    const t = await topology(ctx);
    publicRoute(t);
    check(t.items.length < 3, "All secondary interface slots are occupied.");
    check(!ctx.items.some(row => row.kind === "firewall"), "Check the dedicated VM firewall before adding interfaces.");
    return null;
  };
  const attachmentCheck = async () => {
    if (isLegacy || !access || !policy || !vpc || attached) return null;
    const dedicated = vpcPolicy(policy);
    if (dedicated) {
      await verifyVpcPolicy(ctx, dedicated, null);
    } else {
      const defaults = raw((await read("/networking/firewalls/settings")).default_firewall_ids);
      const selected = defaults.vpc_interface;
      check(typeof selected === "number" && Number.isSafeInteger(selected) && selected > 0,
        "No default VPC firewall is configured. Contact support for an approved dedicated policy.");
    }
    return null;
  };
  const [routeIssue, vpcIssue, vlanIssue, edits, attachmentIssue] = await Promise.all([
    adapterState().catch(explanation),
    vpc ? verifyVpc(ctx, vpc).then(() => null, explanation) :
      network || attached ? "The regional VPC needs review." : null,
    segment ? vlan(ctx, segment.meta.group).then(() => null, explanation) : null,
    editOptions(ctx, vpc),
    attachmentCheck().catch(explanation),
  ]);
  const linked = (row: Item | undefined) => row ? { key: row.id, revision: row.updated_at, state: row.state } : null;
  return {
    access, blocked, legacy: isLegacy,
    canUpgrade: isLegacy && !ctx.items.length && !!ctx.grants.upgrade,
    name: server.name, serverId: server.id, region: server.region,
    adapters: adapters?.groups ?? null, observedAt: new Date().toISOString(),
    network: vpc ? projectVpc(vpc) : null, link: linked(attached), vlan: linked(segment),
    vpcFirewall, routeIssue, vpcIssue, vlanIssue, edits, attachmentIssue,
    allowVpc: !!ctx.grants.vpc,
    vlanGroup: groupCode(owner, server.region, ctx.grants.vlan?.group),
  };
}

export type PrivateDetail = Awaited<ReturnType<typeof detail>>;

export async function networkIndex(owner: string) {
  try {
    return reply(await inventory(await createWorkerClient(), owner));
  } catch (error) {
    return reject(error instanceof NetworkError ? error.status : 503, explanation(error));
  }
}

export async function networkMachine(req: Request, serverId: number, owner: string) {
  if (!Number.isSafeInteger(serverId) || serverId <= 0) return reject(400, "Invalid VM.");
  if (req.method === "POST") return manageNetworks(req, serverId, owner, true);
  if (req.method !== "GET") return reject(405, "Unsupported method.");
  try {
    return reply(await detail(await createWorkerClient(), serverId, owner));
  } catch (error) {
    return reject(error instanceof NetworkError ? error.status : 502, explanation(error));
  }
}
