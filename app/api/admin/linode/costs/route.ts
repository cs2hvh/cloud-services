import { requireAdmin } from "@/lib/supabase/auth";
import { createServiceClient } from "@/lib/supabase/server";
import { computeCostSummary, type ComputeCostRow, type UpstreamRate } from "@/lib/billing/compute-costs";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store" };
const PAGE = 500;

async function pages<T>(load: (a: number, b: number) => PromiseLike<{ data: unknown; error: unknown }>): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await load(from, from + PAGE - 1);
    if (error || !Array.isArray(data)) throw new Error("Cost input unavailable");
    rows.push(...(data as T[]));
    if (data.length < PAGE) return rows;
  }
}

// Aggregate estimates only. No user, IP, VM, billing or provider identifiers
// are returned. Users with standard customer API keys have no operator role.
export async function GET() {
  const admin = await requireAdmin();
  if (!admin.ok) return Response.json({ ok: false, error: "Forbidden" }, { status: 403, headers });
  try {
    const db = await createServiceClient();
    const [rows, rates, meters] = await Promise.all([
      pages<ComputeCostRow>((a, b) => db.from("servers")
        .select("location,plan_slug,status,billing_service_id,hourly_cost,backups_enabled:details->linode->backups_enabled")
        .eq("provider", "linode").is("billing_end", null).order("id").range(a, b)),
      pages<UpstreamRate>((a, b) => db.from("linode_types")
        .select("id,hourly_usd,region_prices,backups_hourly_usd,synced_at").order("id").range(a, b)),
      pages<{service_id: string}>((a, b) => db.schema("billing").from("service_meters")
        .select("service_id").eq("service_type", "compute").eq("status", "active")
        .is("ended_at", null).order("id").range(a, b)),
    ]);
    const summary = computeCostSummary(rows, rates, new Set(meters.map(row => row.service_id)));
    return Response.json({ ok: true, as_of: new Date().toISOString(), summary }, { headers });
  } catch {
    return Response.json({ ok: false, error: "Unable to verify compute costs." }, { status: 503, headers });
  }
}
