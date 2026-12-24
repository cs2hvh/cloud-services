import { HOURS_PER_MONTH as HOURS_IN_MONTH } from "@/lib/pricing/linode-catalog";

export type ComputeCostRow = {
  location: string | null;
  plan_slug: string | null;
  status: string;
  billing_service_id: string | null;
  hourly_cost: number | null;
  backups_enabled: boolean | null;
};
export type UpstreamRate = {
  id: string;
  hourly_usd: number | null;
  backups_hourly_usd: number | null;
  region_prices: { id: string; hourly?: number; backups_hourly?: number | null }[] | null;
  synced_at: string | null;
};

const round = (n: number) => Number(n.toFixed(6));

/** Only matched, active meter and catalog pairs contribute to either side
 * of margin. Count missing data separately, never turn a gap into a zero. */
export function computeCostSummary(rows: ComputeCostRow[], rates: UpstreamRate[], meters: Set<string>) {
  const catalog = new Map(rates.map(row => [row.id, row]));
  let quoted = 0, cost = 0, matched = 0, missingMeter = 0, unknownPrice = 0, otherState = 0, negative = 0;
  let oldestSync: string | null = null;
  for (const row of rows) {
    if (!["running", "stopped", "active", "provisioning"].includes(row.status)) { otherState++; continue; }
    const metered = !!row.billing_service_id && meters.has(row.billing_service_id);
    if (!metered) missingMeter++;
    const plan = catalog.get((row.plan_slug ?? "").replace(/^linode:/, ""));
    const regional = plan?.region_prices?.find(price => price.id === row.location);
    const base = Number(regional?.hourly ?? plan?.hourly_usd);
    const backup = row.backups_enabled ? Number(regional?.backups_hourly ?? plan?.backups_hourly_usd) : 0;
    const hourly = Number(row.hourly_cost);
    if (!plan || !row.location || typeof row.backups_enabled !== "boolean" ||
        !Number.isFinite(base + backup + hourly) || base <= 0 || hourly <= 0 ||
        (row.backups_enabled && backup <= 0)) {
      unknownPrice++;
      continue;
    }
    if (!metered) continue;
    if (plan.synced_at && (!oldestSync || plan.synced_at < oldestSync)) oldestSync = plan.synced_at;
    matched++;
    quoted += hourly;
    cost += base + backup;
    if (hourly < base + backup) negative++;
  }
  const totals = (hours: number) => matched ? {
    quoted_usd: round(quoted * hours),
    estimated_cost_usd: round(cost * hours),
    estimated_gross_profit_usd: round((quoted - cost) * hours),
  } : null;
  return {
    inventory: rows.length, matched, missing_meter: missingMeter, unknown_price: unknownPrice,
    excluded_state: otherState, negative_margin: negative, oldest_catalog_sync: oldestSync,
    hourly: totals(1), monthly: totals(HOURS_IN_MONTH), hours_per_month: HOURS_IN_MONTH,
    estimated_margin_pct: matched ? round(100 * (quoted - cost) / quoted) : null,
    basis: "Matched VM quotes and current regional list prices including applicable backup rates. Stopped VMs are included.",
    exclusions: "Estimates exclude untracked VMs, unattached resources, transfer, credits, discounts, taxes and actual provider invoices. Missing meter and price counts can overlap.",
  };
}

export type CostReport = ReturnType<typeof computeCostSummary>;
