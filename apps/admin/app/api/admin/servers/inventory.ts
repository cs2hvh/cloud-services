import type { SupabaseClient } from "@supabase/supabase-js";
import type { ServerRow } from "@admin/components/servers/types";

export const headers = { "Cache-Control": "private, no-store" };
export const columns = "id,name,ip,provider,linode_id,vmid,node,location,plan_slug,os,cpu_cores,memory_mb,disk_gb,status,owner_id,owner_email,hourly_cost,monthly_cost,created_at,billing_start,billing_end,billing_service_id,stage:details->provisioning->>stage,backups_enabled:details->linode->backups_enabled";

type RecordRow = Omit<ServerRow, "meter" | "lease" | "backups_enabled"> & {
  billing_service_id: string | null;
  backups_enabled: unknown;
};

// Supplemental lookups are restricted to the requested page. A failed read is
// displayed as unknown, never an indication that a VM is safe to modify.
export async function withDiagnostics(db: SupabaseClient, rows: RecordRow[]): Promise<ServerRow[]> {
  if (!rows.length) return [];
  const ids = rows.map(row => row.id);
  const keys = rows.flatMap(row => row.billing_service_id ? [row.billing_service_id] : []);
  const [meterRows, leaseRows] = await Promise.allSettled([
    keys.length ? db.schema("billing").from("service_meters").select("service_id,user_id", { count: "exact" })
      .eq("service_type", "compute").eq("status", "active").is("ended_at", null).in("service_id", keys)
      : Promise.resolve({ data: [], error: null, count: 0 }),
    db.from("compute_vm_leases").select("server_id,kind,expires_at", { count: "exact" })
      .in("server_id", ids).gt("expires_at", new Date().toISOString()),
  ]);
  const m = meterRows.status === "fulfilled" ? meterRows.value : null;
  const l = leaseRows.status === "fulfilled" ? leaseRows.value : null;
  const meters = m && !m.error && m.data && m.data.length === m.count ? m.data : null;
  const leases = l && !l.error && l.data && l.data.length === l.count ? l.data : null;
  return rows.map(({ billing_service_id, ...row }) => {
    const expected = !row.billing_end && ["running", "active", "stopped", "provisioning"].includes(row.status);
    const meter = meters?.find(item => item.service_id === billing_service_id);
    const lease = leases?.find(item => Number(item.server_id) === Number(row.id));
    return {
      ...row,
      backups_enabled: typeof row.backups_enabled === "boolean" ? row.backups_enabled : null,
      meter: billing_service_id && !meters ? "unknown" : meter
        ? row.owner_id !== meter.user_id ? "owner mismatch" : expected ? "active" : "check meter"
        : expected ? "missing" : "inactive",
      lease: !leases ? "unknown" : lease ? { kind: String(lease.kind), until: String(lease.expires_at) } : null,
    };
  });
}
