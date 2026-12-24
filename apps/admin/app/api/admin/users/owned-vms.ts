import type { SupabaseClient } from "@supabase/supabase-js";
import { VM_STATUSES } from "./directory";

export type OwnedVm = {
  id: number;
  name: string;
  os: string | null;
  status: string;
  created_at: string;
  region: string | null;
  cpu_cores: number | null;
  memory_mb: number | null;
  hourly_cost: number | null;
};

export const fleetFor = (id: string) => `/servers?owner=${encodeURIComponent(id)}`;
export const machineLink = (id: number) => `/servers?vm=${id}`;

/** Show the newest resources, with an exact total for the full fleet link. */
export async function ownedVms(db: SupabaseClient, owner: string) {
  try {
    const { data, error, count } = await db.from("servers")
      .select("id, name, os, status, created_at, provider, location, cpu_cores, memory_mb, hourly_cost", { count: "exact" })
      .eq("owner_id", owner).in("status", VM_STATUSES)
      .order("created_at", { ascending: false }).order("id").limit(50);
    if (error || !data || count == null) return null;
    const locations = (provider: string) => Array.from(new Set(
      data.filter(vm => vm.provider === provider && vm.location).map(vm => String(vm.location)),
    ));
    const regions = locations("linode");
    const hosts = locations("proxmox");
    const [publicRegions, localRegions] = await Promise.all([
      regions.length ? db.from("linode_regions").select("id,label").in("id", regions) : { data: [] },
      hosts.length ? db.from("proxmox_hosts").select("id,display_region,region").in("id", hosts) : { data: [] },
    ]);
    const publicLabels = new Map((publicRegions.data ?? []).map(r => [String(r.id), r.label]));
    const localLabels = new Map((localRegions.data ?? []).map(r => [String(r.id), r.display_region || r.region]));
    const machines: OwnedVm[] = data.map(vm => {
      const hourly = vm.hourly_cost == null ? null : Number(vm.hourly_cost);
      return {
        id: Number(vm.id), name: vm.name, os: vm.os, status: vm.status,
        created_at: vm.created_at, cpu_cores: vm.cpu_cores, memory_mb: vm.memory_mb,
        region: vm.provider === "linode"
          ? publicLabels.get(String(vm.location)) || vm.location || null
          : localLabels.get(String(vm.location)) || null,
        hourly_cost: hourly !== null && Number.isFinite(hourly) && hourly >= 0 ? hourly : null,
      };
    });
    return { machines, count };
  } catch {
    return null;
  }
}

export function vmSummary(fleet: Awaited<ReturnType<typeof ownedVms>>) {
  if (!fleet) return null;
  const { machines, count } = fleet;
  const billable = machines.filter(vm => ["running", "stopped", "provisioning"].includes(vm.status));
  return {
    count,
    hourly: count === machines.length && billable.every(vm => vm.hourly_cost !== null)
      ? billable.reduce((total, vm) => total + Number(vm.hourly_cost), 0)
      : null,
  };
}
