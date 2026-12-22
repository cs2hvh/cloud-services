import type { SupabaseClient } from "@supabase/supabase-js";
import { computeHourEligibility } from "./compute-hour.ts";

export interface ComputeVersion {
  meter_id: string;
  service_id: string;
  user_id: string;
  plan_key: string;
  units: number;
  hourly_cost: number | null;
  resource_status: string;
  meter_status: string;
  meter_started_at: string;
  valid_from: string;
  valid_to: string | null;
}

type Decision = { state: "eligible" } | { state: "skip" | "review"; reason: string };
export type HistoricalCompute = ComputeVersion & { decision: Decision };

const billable = new Set(["running", "active", "provisioning", "stopped"]);
const terminal = new Set(["destroyed", "deleted", "terminated", "failed", "error"]);

/** Versions arrive in service/time order from the interval RPC. Keep the
 * existing started-hour rule, never collect a partial final hour, and never
 * invent a blended price or choose between payers when terms changed. */
export function decideComputeHour(rows: ComputeVersion[], period: Date): Decision {
  const start = period.getTime();
  const end = start + 3_600_000;
  const first = rows[0];
  if (!first || computeHourEligibility(first.meter_started_at, period) === "invalid") {
    return { state: "review", reason: "Invalid compute interval" };
  }
  if (computeHourEligibility(first.meter_started_at, period) === "before-start") {
    return { state: "skip", reason: "Period ended before the VM meter opened" };
  }
  let until = start;
  let hadInactive = false;
  let hadActive = false;
  let mixed = false;
  for (const [n, row] of rows.entries()) {
    const from = Date.parse(row.valid_from);
    const to = row.valid_to === null ? end : Math.min(end, Date.parse(row.valid_to));
    if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to || to <= start ||
        (n > 0 && from !== until) || row.service_id !== first.service_id) {
      return { state: "review", reason: "Incomplete or overlapping compute history" };
    }
    if (n === 0 && from > start && Date.parse(row.meter_started_at) < start) {
      return { state: "review", reason: "Missing initial compute interval" };
    }
    until = to;
    if (row.meter_status === "suspended" || terminal.has(row.resource_status)) {
      hadInactive = true;
      continue;
    }
    if (row.meter_status !== "active" || !billable.has(row.resource_status)) {
      return { state: "review", reason: "Unverified compute state: " + row.resource_status };
    }
    hadActive = true;
    if (row.meter_id !== first.meter_id || row.user_id !== first.user_id ||
        row.plan_key !== first.plan_key || row.units !== first.units || row.hourly_cost !== first.hourly_cost) {
      mixed = true;
    }
  }
  if (!hadActive || until < end || terminal.has(rows[rows.length - 1].resource_status)) {
    return { state: "skip", reason: "Inactive or partial final compute hour" };
  }
  if (mixed || hadInactive) return { state: "review", reason: "Compute terms changed within the hour" };
  if (!first.user_id || !first.plan_key || !(Number(first.units) > 0)) {
    return { state: "review", reason: "Incomplete compute pricing inputs" };
  }
  return { state: "eligible" };
}

/** No account activity, live server state or current prices are used for a replay. */
export async function loadComputeHistory(
  db: SupabaseClient, period: Date, allowLegacy: boolean,
): Promise<HistoricalCompute[] | null> {
  const byId = new Map<string, ComputeVersion[]>();
  const size = 500;
  for (let from = 0; ; from += size) {
    const { data, error } = await db.schema("billing")
      .rpc("compute_hour_intervals", { p_period_start: period.toISOString() })
      .order("service_id").order("valid_from").order("id").range(from, from + size - 1);
    if (error) {
      // A rolling deploy can precede the migration. Only the normal scheduled
      // sweep may keep its pre-migration behavior. A named replay never may.
      if (allowLegacy && from === 0 && error.code === "PGRST202" &&
          error.message.includes("compute_hour_intervals")) return null;
      throw new Error("Compute interval read failed: " + error.message);
    }
    if (!Array.isArray(data)) throw new Error("Invalid compute interval result");
    for (const row of data as ComputeVersion[]) {
      const versions = byId.get(row.service_id) ?? [];
      versions.push(row);
      byId.set(row.service_id, versions);
    }
    if (data.length < size) break;
  }
  return Array.from(byId.values(), rows => ({ ...rows[0], decision: decideComputeHour(rows, period) }));
}
