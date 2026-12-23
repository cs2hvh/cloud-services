import { HOURS_PER_MONTH } from "@/lib/pricing/linode-catalog";

// Types shared by the admin reads and their UI. Keep browser imports free of
// Supabase and provider clients.
export type Stock = "available" | "sold_out" | "unknown" | "stale";
export type Counts = Record<Stock, number>;
export type RegionChoice = {
  id: string; label: string; is_active: boolean; compute: boolean; status: string;
};
export type Region = RegionChoice & {
  country: string; capabilities: string[]; synced_at: string | null;
  last_check: string | null; stock: Counts; by_generation: Record<string, Counts>;
  high_memory: Counts;
};
export type Rates = {
  hourly_usd: number | null;
  backups_hourly_usd: number | null;
  regional_compute: boolean;
  regional_backup: boolean;
};
export type Plan = Rates & {
  id: string; label: string; class: string; family: string; generation: string;
  vcpus: number; memory_mb: number; disk_mb: number; transfer_gb: number;
  type_is_active: boolean; pricing_is_active: boolean; excluded: boolean;
  markup_pct: number; floor_per_hour_usd: number; has_pricing: boolean;
  synced_at: string | null; checked_at: string | null; stock: Counts;
  resale_hourly_usd: number | null; resale_monthly_usd: number | null;
};
export type Instance = {
  id: number; name: string; status: string; owner_email: string | null; owner_id: string | null;
  linode_id: number | null; location: string | null; type_id: string | null;
  hourly_cost: number | null; linode_hourly_usd: number | null; margin_pct: number | null;
  backups_enabled: boolean | null; synced_at: string | null;
};
export type PlansResponse = { plans: Plan[]; regions: RegionChoice[]; region: string | null };
export type RegionResponse = { regions: Region[] };
export type InstanceFilter = { type?: string; region?: string };
export type StockFilter = Stock | "all";
export type PlanFilter = { listedOnly?: boolean; search?: string; region?: string; generation?: string; family?: string; stock?: StockFilter };

export const STOCK_LABELS: Record<Stock, string> = {
  available: "In stock", sold_out: "Sold out", unknown: "Unknown", stale: "Stale",
};
export const MAX_AGE_HOURS = 2;
export const stockKeys = Object.keys(STOCK_LABELS) as Stock[];
export const emptyCounts = (): Counts => ({ available: 0, sold_out: 0, unknown: 0, stale: 0 });
export const total = (counts: Counts) => stockKeys.reduce((sum, key) => sum + counts[key], 0);

export function isStale(value: string | null, now = Date.now()) {
  const time = Date.parse(value ?? "");
  return !Number.isFinite(time) || time > now + 60_000 || now - time > MAX_AGE_HOURS * 3_600_000;
}

export function generation(id: string) {
  const code = /^(?:linode:)?g(\d+)(?:-|$)/i.exec(id);
  return code ? `G${code[1]}` : "Other";
}

export function family(type: { class: string; id: string }) {
  const key = type.class.toLowerCase().replace(/[-_ ]/g, "");
  if (key === "gpu" || key === "accelerated") return key === "gpu" ? "GPU" : "Accelerated";
  if (["highmem", "highmemory"].includes(key) || /-high-?mem(?:ory)?-/i.test(type.id)) return "High memory";
  if (key === "nanode" || key === "standard") return "Shared";
  if (key === "dedicated") return "Dedicated";
  if (key === "premium") return "Premium";
  return type.class || "Other";
}

export function validRate(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const price = Number(value);
  return Number.isFinite(price) && price > 0 ? price : null;
}

export const HOURS = HOURS_PER_MONTH;
const round = (amount: number, decimals: number) => Math.round(amount * 10 ** decimals) / 10 ** decimals;

// Floor applies to compute only. Round the two components independently,
// as in the deployment quote, before adding the optional backup charge.
export function resale(rates: Rates, markup: number, floor: number) {
  const hourly = rates.hourly_usd === null ? null : round(Math.max(rates.hourly_usd * markup, floor), 5);
  const backup = rates.backups_hourly_usd === null ? null : round(rates.backups_hourly_usd * markup, 5);
  return {
    hourly, monthly: hourly === null ? null : round(hourly * HOURS, 2),
    backup, combined: hourly === null || backup === null ? null : round(hourly + backup, 5),
  };
}
