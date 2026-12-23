import type { SupabaseClient } from "@supabase/supabase-js";
import { EXCLUDED_LINODE_CLASSES } from "@/lib/pricing/linode-catalog";
import {
  emptyCounts, family, generation, isStale, resale, validRate,
  type Counts, type Instance, type Plan, type Rates, type Region, type RegionChoice, type Stock,
} from "@admin/components/admin/linode/catalog";

export const privateHeaders = { "Cache-Control": "private, no-store" };
export function unavailable() {
  return Response.json({ ok: false, error: "Catalog data is unavailable. Refresh to try again." },
    { status: 503, headers: privateHeaders });
}

type ReadPage = (from: number, to: number) => PromiseLike<{ data: unknown; error: unknown }>;

// Keep the order unique across all pages. A failed page invalidates the
// complete snapshot, so it can never be rendered as missing stock or a zero.
export async function pages<T>(get: ReadPage): Promise<T[]> {
  const rows: T[] = [];
  const size = 500;
  for (let from = 0; ; from += size) {
    const { data, error } = await get(from, from + size - 1);
    if (error || !Array.isArray(data)) throw new Error("Incomplete catalog");
    rows.push(...data);
    if (data.length < size) return rows;
  }
}

export type RateRow = {
  id: string; hourly_usd: unknown; backups_hourly_usd: unknown;
  region_prices: { id: string; hourly?: unknown; backups_hourly?: unknown }[] | null;
  synced_at: string | null;
};
type TypeRow = RateRow & {
  label: string; class: string; vcpus: number; memory_mb: number; disk_mb: number;
  transfer_gb: number; is_active: boolean;
};
type Pricing = { type_id: string; markup_pct: number; floor_per_hour_usd: number; is_active: boolean };
type Location = Omit<Region, "stock" | "by_generation" | "high_memory" | "last_check" | "compute">;
type Pair = { region_id: string; type_id: string; available: boolean | null; checked_at: string | null };

export function ratesFor(row: RateRow, region: string | null): Rates {
  const overrides = region && Array.isArray(row.region_prices)
    ? row.region_prices.filter(entry => entry?.id === region) : [];
  const match = overrides[0];
  const regional_compute = match?.hourly != null;
  const regional_backup = match?.backups_hourly != null;
  const ambiguous = overrides.length > 1 || (row.region_prices != null && !Array.isArray(row.region_prices));
  return {
    hourly_usd: ambiguous ? null : validRate(match?.hourly ?? row.hourly_usd),
    backups_hourly_usd: ambiguous ? null : validRate(match?.backups_hourly ?? row.backups_hourly_usd),
    regional_compute, regional_backup,
  };
}

function stockFor(pair: Pair | undefined, type: Pick<RateRow, "synced_at">, region: Location, now: number): Stock {
  if (typeof pair?.available !== "boolean" || !pair.checked_at || !Number.isFinite(Date.parse(pair.checked_at))) return "unknown";
  const checked = Date.parse(pair.checked_at);
  // A region call can fail while the rest of the sync succeeds. Such older
  // rows survive upsert, including old "available" and "sold out" values.
  if (isStale(pair.checked_at, now) || checked < Date.parse(type.synced_at ?? "") ||
      checked < Date.parse(region.synced_at ?? "")) return "stale";
  return pair.available ? "available" : "sold_out";
}

// One type per drilldown. Keep raw overrides and the full availability
// matrix off the wire, including when the operator selects an unknown ID.
export async function readTypeCoverage(db: SupabaseClient, typeId: string) {
  const { data: type, error } = await db.from("linode_types")
    .select("id,hourly_usd,backups_hourly_usd,region_prices,synced_at").eq("id", typeId).maybeSingle();
  if (error) throw new Error("Type unavailable");
  if (!type) return null;
  const [locations, checks] = await Promise.all([
    pages<Location>((a,b) => db.from("linode_regions")
      .select("id,label,capabilities,status,is_active,synced_at").order("label").order("id").range(a,b)),
    pages<Pair>((a,b) => db.from("linode_region_availability")
      .select("region_id,type_id,available,checked_at").eq("type_id", typeId).order("region_id").range(a,b)),
  ]);
  const byRegion = new Map(checks.map(item => [item.region_id, item]));
  if (byRegion.size !== checks.length) throw new Error("Inconsistent availability");
  const now = Date.now();
  return locations.filter(r => r.capabilities?.includes("Linodes")).map(region => {
    const pair = byRegion.get(region.id);
    return {
      id: region.id, label: region.label, is_active: region.is_active, status: region.status,
      stock: stockFor(pair, type, region, now), checked_at: pair?.checked_at ?? null,
      ...ratesFor(type, region.id),
    };
  });
}

export async function readCatalog(db: SupabaseClient) {
  const [types, pricing, locations, checks] = await Promise.all([
    pages<TypeRow>((a,b) => db.from("linode_types")
      .select("id,label,class,vcpus,memory_mb,disk_mb,transfer_gb,hourly_usd,region_prices,backups_hourly_usd,is_active,synced_at")
      .order("id").range(a,b)),
    pages<Pricing>((a,b) => db.from("linode_pricing")
      .select("type_id,markup_pct,floor_per_hour_usd,is_active").order("type_id").range(a,b)),
    pages<Location>((a,b) => db.from("linode_regions")
      .select("id,label,country,capabilities,status,is_active,synced_at").order("label").order("id").range(a,b)),
    pages<Pair>((a,b) => db.from("linode_region_availability")
      .select("region_id,type_id,available,checked_at").order("region_id").order("type_id").range(a,b)),
  ]);
  return catalogView(types, pricing, locations, checks);
}

export function catalogView(types: TypeRow[], pricing: Pricing[], locations: Location[], checks: Pair[], now = Date.now()) {
  const prices = new Map(pricing.map(p => [p.type_id, p]));
  const pairs = new Map<string, Pair>();
  for (const row of checks) {
    const key = `${row.region_id}:${row.type_id}`;
    if (pairs.has(key)) throw new Error("Duplicate stock row");
    pairs.set(key, row);
  }

  const regions: Region[] = locations.map(row => ({
    id: row.id, label: row.label, country: row.country, status: row.status, is_active: row.is_active,
    capabilities: row.capabilities ?? [], compute: row.capabilities?.includes("Linodes") ?? false,
    synced_at: row.synced_at, last_check: null, stock: emptyCounts(), by_generation: {}, high_memory: emptyCounts(),
  }));

  const plans = (regionId: string | null): Plan[] => types.map(type => {
    const stock = emptyCounts();
    const gen = generation(type.id);
    const group = family(type);
    const override = prices.get(type.id);
    const markup = Number(override?.markup_pct ?? 1);
    const floor = Number(override?.floor_per_hour_usd ?? 0);
    if (!Number.isFinite(markup) || markup < 1 || !Number.isFinite(floor) || floor < 0) {
      throw new Error("Invalid pricing rules");
    }
    const rates = ratesFor(type, regionId);
    const quote = resale(rates, markup, floor);
    const excluded = EXCLUDED_LINODE_CLASSES.has(type.class);
    let checked: string | null = null;
    for (const region of regions) {
      if (!region.compute || (regionId && region.id !== regionId)) continue;
      const pair = pairs.get(`${region.id}:${type.id}`);
      stock[stockFor(pair, type, region, now)]++;
      if (regionId) checked = pair?.checked_at ?? null;
    }
    return {
      id: type.id, label: type.label, class: type.class, family: group, generation: gen,
      vcpus: type.vcpus, memory_mb: type.memory_mb, disk_mb: type.disk_mb, transfer_gb: type.transfer_gb,
      type_is_active: type.is_active, pricing_is_active: override?.is_active ?? true,
      has_pricing: !!override, markup_pct: markup, floor_per_hour_usd: floor,
      excluded, stock, synced_at: type.synced_at, checked_at: checked, ...rates,
      resale_hourly_usd: quote.hourly, resale_monthly_usd: quote.monthly,
    };
  });

  // Regions count listed CPU candidates only. Keep suspended regions visible
  // so operators can inspect stock before choosing to enable them.
  const candidates = types.filter(t => t.is_active && !EXCLUDED_LINODE_CLASSES.has(t.class) &&
    prices.get(t.id)?.is_active !== false);
  for (const region of regions) {
    if (!region.compute) continue;
    for (const type of candidates) {
      const row = pairs.get(`${region.id}:${type.id}`);
      const stock = stockFor(row, type, region, now);
      const gen = generation(type.id);
      region.stock[stock]++;
      (region.by_generation[gen] ??= emptyCounts())[stock]++;
      if (family(type) === "High memory") region.high_memory[stock]++;
      if (row?.checked_at && Date.parse(row.checked_at) > (region.last_check ? Date.parse(region.last_check) : 0)) {
        region.last_check = row.checked_at;
      }
    }
  }
  const choices: RegionChoice[] = regions.filter(r => r.compute).map(({ id, label, status, is_active }) =>
    ({ id, label, status, is_active, compute: true }));
  const coverage = emptyCounts();
  for (const r of regions) {
    for (const key of Object.keys(coverage) as (keyof Counts)[]) coverage[key] += r.stock[key];
  }
  const newest = locations.map(l => l.synced_at).filter((t): t is string => !!t && Number.isFinite(Date.parse(t)))
    .sort((a,b) => Date.parse(b) - Date.parse(a))[0] ?? null;
  return {
    plans, choices, regions, summary: {
      types: types.length, listedTypes: candidates.length,
      regions: regions.length, enabledRegions: choices.filter(r => r.is_active).length,
      pricingRows: types.filter(t => prices.has(t.id)).length, lastSyncedAt: newest, coverage,
    },
  };
}

type ServerRow = Omit<Instance, "type_id" | "linode_hourly_usd" | "margin_pct" | "synced_at" | "backups_enabled"> & {
  plan_slug: string | null; backups_enabled: unknown;
};

export function instanceView(row: ServerRow, rates: Map<string, RateRow>, now = Date.now()): Instance {
  const type = row.plan_slug?.replace(/^linode:/, "") || null;
  const plan = type ? rates.get(type) : undefined;
  const price = plan && row.location ? ratesFor(plan, row.location) : null;
  const backup = row.backups_enabled === false ? 0 : row.backups_enabled === true ? price?.backups_hourly_usd : null;
  const cost = price?.hourly_usd != null && backup != null ? Number((price.hourly_usd + backup).toFixed(8)) : null;
  const customer = validRate(row.hourly_cost);
  return {
    id: row.id, name: row.name, owner_email: row.owner_email, owner_id: row.owner_id,
    linode_id: row.linode_id, location: row.location, type_id: type, status: row.status,
    hourly_cost: customer, backups_enabled: typeof row.backups_enabled === "boolean" ? row.backups_enabled : null,
    linode_hourly_usd: cost, synced_at: plan?.synced_at ?? null,
    margin_pct: cost !== null && customer && !isStale(plan?.synced_at ?? null, now) ? 100 * (customer - cost) / customer : null,
  };
}
