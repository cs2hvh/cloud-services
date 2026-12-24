import { LinodeClient } from "@/lib/services/linode/client";
import type { LinodeInstanceStats } from "@/lib/services/linode/types";
import { historyMonths, instanceHistory } from "./stats";
import { monitorSamples } from "./observability";

type TrafficSample = {
  time: number; // Unix seconds, including any fractional part
  net_in_bytes_per_second: number;
  net_out_bytes_per_second: number;
};

export type MonthlyLegacySample = TrafficSample & {
  cpu_total_percent: number;
  disk_blocks_written: number;
};

export type MonthlyMonitorSample = TrafficSample & {
  cpu_percent: number;
  disk_iops: number;
};

export type MonthlySample = MonthlyLegacySample | MonthlyMonitorSample;

export type MonthlyMetrics = {
  month: string;
  start: string;
  end_exclusive: string;
} & (
  | { source?: undefined; samples: MonthlyLegacySample[] }
  | { source: "monitor"; samples: MonthlyMonitorSample[] }
);

function validRate(value: number | null): value is number {
  return value !== null && Number.isFinite(value) && value >= 0;
}

// Both callers verify instance ownership first. Only the local server row
// supplies the upstream ID and earliest permitted sample, never query params.
export async function metricsHistory(
  server: Record<string, unknown>,
  query: URLSearchParams,
  now = Date.now(),
) {
  const id = server.linode_id;
  if (server.provider !== "linode" || typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) {
    return { ok: false as const, status: 422, code: "NOT_SUPPORTED", message: "Monthly metrics are unavailable for this server." };
  }
  const months = query.getAll("month");
  const range = months.length === 1 && typeof server.created_at === "string"
    ? historyMonths(server.created_at, now).find(item => item.month === months[0]) : undefined;
  if (!range) {
    return { ok: false as const, status: 400, code: "INVALID_MONTH",
      message: "Select a previous month (YYYY-MM) within the server lifetime and the 93-day monitoring window." };
  }

  const [year, month] = range.month.split("-").map(Number);
  const start = Date.parse(range.start);
  const end = Date.parse(range.end_exclusive);
  const inside = (seconds: number) => seconds >= start / 1000 && seconds < end / 1000;
  let legacyUnavailable = false;
  try {
    const result = await LinodeClient.request<LinodeInstanceStats>(
      "GET", `/linode/instances/${id}/stats/${year}/${month}`, undefined, { timeout: 12_000, retry: false },
    );
    if (!Array.isArray(result?.data?.cpu)) throw new Error("Missing statistics");
    const samples = instanceHistory(result.data, "aggregate")
      .filter(point => inside(point.time))
      .map(point => ({
        time: point.time,
        cpu_total_percent: point.cpu,
        net_in_bytes_per_second: point.net_in,
        net_out_bytes_per_second: point.net_out,
        // The legacy stats schema describes io.io as blocks written.
        disk_blocks_written: point.disk_read,
      }));
    if (samples.length) {
      const data: MonthlyMetrics = { ...range, samples };
      return { ok: true as const, data };
    }
  } catch {
    legacyUnavailable = true;
  }

  // Never mix aggregate CPU and blocks written with normalized CPU and
  // IOPS. Monitor can return partial series or the start of the next month.
  const readings = await monitorSamples(id, {
    month: { start, end }, since: Date.parse(server.created_at as string),
  }).catch(() => []);
  const complete: MonthlyMonitorSample[] = [];
  for (const { time, cpu, disk_iops, net_in, net_out } of readings) {
    if (!inside(time) || !Number.isFinite(time) || !validRate(cpu) || cpu > 100 ||
        !validRate(disk_iops) || !validRate(net_in) || !validRate(net_out)) continue;
    complete.push({
      time, cpu_percent: cpu, disk_iops,
      net_in_bytes_per_second: net_in,
      net_out_bytes_per_second: net_out,
    });
  }
  if (complete.length) {
    const data: MonthlyMetrics = { ...range, source: "monitor", samples: complete };
    return { ok: true as const, data };
  }
  if (legacyUnavailable) {
    return { ok: false as const, status: 502, code: "UPSTREAM_ERROR", message: "Monthly metrics are temporarily unavailable." };
  }
  const data: MonthlyMetrics = { ...range, samples: [] };
  return { ok: true as const, data };
}
