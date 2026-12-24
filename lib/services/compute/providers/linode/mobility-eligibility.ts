import { isIPv4 } from "node:net";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getLinodeDeployEnabled } from "@/lib/admin/platform-settings";
import { LinodeClient } from "@/lib/services/linode/client";
import { getLinodeCatalog, resolveLinodePlanPrice, isTypeAvailableInRegion } from "@/lib/pricing/linode-catalog";

export class MobilityError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

const required = {
  request_id: z.string().uuid(),
  confirm_name: z.string().min(1).max(255),
  expected_hourly_usd: z.number().finite().positive(),
  acknowledge: z.literal(true),
};
export const mobilityRequest = z.discriminatedUnion("action", [
  z.object({ ...required, action: z.literal("clone"), label: z.string().trim()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{1,62}[a-zA-Z0-9]$/) }).strict(),
  z.object({ ...required, action: z.literal("migrate"), region: z.string().regex(/^[a-z0-9-]{2,48}$/) }).strict(),
  z.object({ ...required, action: z.literal("upgrade") }).strict(),
]);
export type MobilityRequest = z.infer<typeof mobilityRequest>;
export type Action = MobilityRequest["action"];
export type ManagedVM = {
  id: number; name: string; owner_id: string; linode_id: number; location: string;
  plan_slug: string; hourly_cost: number; status: string; ip: string; billing_service_id: string; backups?: string;
};
export type Instance = {
  id: number; label: string; type: string; region: string; site_type: string; created: string;
  status: string; disk_encryption: string; tags: string[]; ipv4: string[]; ipv6: string | null;
  has_user_data: boolean; interface_generation: string; placement_group: unknown; lke_cluster_id: unknown;
  backups: { enabled: boolean }; specs: { disk: number; memory: number; vcpus: number };
};
type Disk = { id: number; status: string; size: number; filesystem: string; disk_encryption: string };
type Config = {
  id: number; linode_id?: number; interfaces?: Array<{ purpose: string }>;
  devices: Record<string, { disk_id?: number | null; volume_id?: number | null } | null>;
};
type Addresses = {
  ipv4: { public: Array<{
      address: string; linode_id: number; region?: string; public?: boolean; reserved?: boolean; vpc_nat_1_1?: object;
    }>;
    private: unknown[]; shared: unknown[]; reserved?: unknown[]; vpc?: unknown[] };
  ipv6: { global: unknown[] };
};
type ProviderType = { id: string; successor?: string | null; disk: number; memory: number; vcpus: number };
type Region = { id: string; site_type: string; status: string; capabilities: string[] };
export type Target = {
  region: string; regionLabel: string; type: string; planClass: string; vcpus: number;
  memoryMB: number; diskGB: number; hourlyUSD: number;
};

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new MobilityError(409, message);
}

export function verifyOwner(vm: Instance, id: number, owner: string) {
  const owners = vm.tags?.filter(tag => tag.startsWith("owner:"));
  check(vm.id === id && owners?.length === 1 && owners[0] === `owner:${owner}` &&
    vm.tags.includes("panel"), "Server ownership could not be verified.");
}

export function readInstance(id: number) {
  return LinodeClient.get<Instance>(`/linode/instances/${id}`, { timeout: 6000 });
}

async function scopedList<T>(id: number, collection: string): Promise<T[]> {
  const result = await LinodeClient.get<{ data: T[]; pages: number; results: number }>(
    `/linode/instances/${id}/${collection}`, { params: { page_size: 100 }, timeout: 6000 });
  // Incomplete lists cannot prove that no unsupported resources are attached.
  check(Array.isArray(result.data) && result.pages <= 1 && result.results === result.data.length,
    "Could not verify the complete set of server resources.");
  return result.data;
}

export async function inspectAttachments(vm: Instance) {
  const id = vm.id;
  const [ips, disks, profiles, volumes, policies, balancers, network] = await Promise.all([
    LinodeClient.get<Addresses>(`/linode/instances/${id}/ips`, { timeout: 6000 }),
    scopedList<Disk>(id, "disks"), scopedList<Config>(id, "configs"),
    scopedList(id, "volumes"), scopedList(id, "firewalls"), scopedList(id, "nodebalancers"),
    vm.interface_generation === "linode"
      ? LinodeClient.get<{ interfaces: Array<{ public?: object; vpc?: object; rdma_vpc?: object; vlan?: object; firewall_id?: number }> }>(
          `/linode/instances/${id}/interfaces`, { timeout: 6000 })
      : null,
  ]);
  const primary = ips.ipv4?.public?.[0];
  const simpleNetwork = "Only a single public network with no private, reserved, VPC or shared addresses is supported.";
  // During a move, the instance's new address can appear before the
  // address record changes region. Do not publish or bill that partial view.
  check(primary && (primary.region === undefined || primary.region === vm.region) && primary.public !== false,
    "The public address is not ready in this region.");
  check(primary && primary.linode_id === id && !primary.reserved && !primary.vpc_nat_1_1 &&
    isIPv4(primary.address) && vm.ipv4?.length === 1 && vm.ipv4[0] === primary.address &&
    ips.ipv4.public.length === 1 && ips.ipv4.private?.length === 0 && ips.ipv4.shared?.length === 0 &&
    !ips.ipv4.reserved?.length && !ips.ipv4.vpc?.length && ips.ipv6?.global?.length === 0, simpleNetwork);
  check(!volumes.length && !policies.length && !balancers.length,
    "Attached volumes, firewalls or load balancers require a coordinated move. Contact support.");
  // The instance-scoped /configs collection normally omits the parent ID.
  // A supplied parent must still agree with the already verified instance.
  check(profiles.length === 1 && (profiles[0].linode_id === undefined || profiles[0].linode_id === id) && profiles[0].devices,
    "Only servers with one complete boot profile can be moved or copied here.");
  const profile = profiles[0];
  check(Number.isSafeInteger(profile.id) && profile.id > 0, "Boot profile information is unavailable.");
  if (network) {
    const nic = network.interfaces?.[0];
    check(network.interfaces?.length === 1 && nic.public && !nic.vpc && !nic.rdma_vpc && !nic.vlan && !nic.firewall_id, simpleNetwork);
  } else {
    check(vm.interface_generation === "legacy_config" && Array.isArray(profile.interfaces) &&
      profile.interfaces.length <= 1 && profile.interfaces.every(i => i.purpose === "public"), simpleNetwork);
  }
  check(disks.length && disks.every(d => Number.isSafeInteger(d.id) && d.id > 0 &&
    d.status === "ready" && Number.isSafeInteger(d.size) && d.size > 0 && !!d.filesystem &&
    d.disk_encryption === vm.disk_encryption), "Disk state or encryption could not be verified.");
  const attached = new Set<number>();
  for (const device of Object.values(profile.devices)) {
    if (!device) continue;
    check(!device.volume_id, "External volume attachments are unsupported.");
    if (device.disk_id != null) {
      check(disks.some(d => d.id === device.disk_id), "A boot disk could not be verified.");
      attached.add(device.disk_id);
    }
  }
  check(attached.size > 0 && attached.size === disks.length, "Every local disk must belong to the boot profile.");
  const layout = disks.map(d => `${d.filesystem}:${d.size}`).sort();
  return { layout, profile: profile.id, ip: primary.address, addressRegion: primary.region };
}

export function checkSource(vm: Instance, source: ManagedVM) {
  verifyOwner(vm, source.linode_id, source.owner_id);
  check(source.status === "stopped" && vm.status === "offline", "Stop this server before cloning, migrating or upgrading.");
  check(vm.type && source.plan_slug === `linode:${vm.type}` && vm.region === source.location,
    "The server configuration changed. Refresh or contact support.");
  check(vm.site_type === "core" && !vm.placement_group && !vm.lke_cluster_id &&
    source.backups !== "true" && vm.backups?.enabled === false,
    "This operation requires a standalone core-region server without an active backup subscription. Use backup deployment to keep existing restore points.");
  check(vm.disk_encryption === "enabled" && vm.has_user_data === false,
    "Self-service moves require encrypted local disks and no attached initialization data.");
}

export async function eligibleTargets(db: SupabaseClient, row: ManagedVM, request?: MobilityRequest) {
  check(row.status === "stopped", "Stop this server before cloning, migrating or upgrading.");
  const vm = await readInstance(row.linode_id);
  checkSource(vm, row);
  const [resources, catalog, regions, oldType, enabled] = await Promise.all([
    inspectAttachments(vm), getLinodeCatalog(db), LinodeClient.getAllPages<Region>("/regions"),
    LinodeClient.get<ProviderType>(`/linode/types/${encodeURIComponent(vm.type)}`),
    getLinodeDeployEnabled(),
  ]);
  check(resources.ip === row.ip && oldType.id === vm.type, "Server details changed. Refresh before continuing.");
  const current = Number(row.hourly_cost);
  check(current > 0 && Number.isFinite(current), "Your current rate could not be verified.");
  const makeTarget = (region: string, type: string, upgrade = false): Target | null => {
    const regionInfo = catalog.regions.find(r => r.id === region);
    const live = regions.find(r => r.id === region);
    const plan = catalog.plans.find(p => p.id === type);
    if (!regionInfo || !live || !plan || live.site_type !== "core" || live.status !== "ok" || regionInfo.status !== "ok" ||
        !live.capabilities?.includes("Disk Encryption") || !live.capabilities.includes("Linodes") ||
        (vm.interface_generation === "linode" && !live.capabilities.includes("Linode Interfaces")) ||
        !isTypeAvailableInRegion(catalog, type, region) || plan.diskGB * 1024 < vm.specs.disk ||
        plan.vcpus < vm.specs.vcpus || plan.memoryMB < vm.specs.memory) return null;
    const rate = upgrade ? current : resolveLinodePlanPrice(plan, region).hourlyUSD;
    if (!Number.isFinite(rate) || rate <= 0) return null;
    return {
      region, regionLabel: regionInfo.label, type, planClass: plan.class, vcpus: plan.vcpus,
      memoryMB: plan.memoryMB, diskGB: plan.diskGB, hourlyUSD: rate,
    };
  };
  const clone = enabled ? makeTarget(vm.region, vm.type) : null;
  const migrations = catalog.regions.filter(r => r.id !== vm.region)
    .map(r => makeTarget(r.id, vm.type)).filter((t): t is Target => !!t);
  const upgrade = oldType.successor && oldType.successor !== vm.type ? makeTarget(vm.region, oldType.successor, true) : null;
  const quotes = { clone, migrations, upgrade };
  if (!request) return { quotes, resources, target: null };
  const target = request.action === "clone" ? clone : request.action === "upgrade" ? upgrade :
    migrations.find(t => t.region === request.region);
  check(target, "That destination or plan is no longer available.");
  check(request.expected_hourly_usd === target.hourlyUSD && request.confirm_name === row.name,
    "The rate or server name changed. Refresh and confirm again.");
  const available = await LinodeClient.getAllPages<{ plan: string; region: string; available: boolean }>(
    `/regions/${encodeURIComponent(target.region)}/availability`);
  check(available.some(a => a.plan === target.type && a.region === target.region && a.available === true),
    "Current capacity could not be confirmed in this region.");
  const targetType = request.action === "upgrade"
      ? await LinodeClient.get<ProviderType>(`/linode/types/${encodeURIComponent(target.type)}`) : oldType;
  check(targetType.id === target.type && targetType.disk === target.diskGB * 1024 &&
    targetType.memory === target.memoryMB && targetType.vcpus === target.vcpus,
    "The destination plan changed. Refresh the catalog before continuing.");
  return { quotes, resources, target };
}
