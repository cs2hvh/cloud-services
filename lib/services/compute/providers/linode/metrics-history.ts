import { LinodeClient } from "@/lib/services/linode/client";
import type { LinodeInstanceStats } from "@/lib/services/linode/types";
import { historyMonths, instanceHistory } from "./stats";

export type MonthlySample = {
  time: number; // Unix seconds, including any fractional part
  cpu_total_percent: number;
  net_in_bytes_per_second: number;
  net_out_bytes_per_second: number;
  disk_blocks_written: number;
};

export type MonthlyMetrics = {
  month: string;
  start: string;
  end_exclusive: string;
  samples: MonthlySample[];
};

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
  try {
    const result = await LinodeClient.request<LinodeInstanceStats>(
      "GET", `/linode/instances/${id}/stats/${year}/${month}`, undefined, { timeout: 12_000, retry: false },
    );
    if (!Array.isArray(result?.data?.cpu)) throw new Error("Missing statistics");
    const start = Date.parse(range.start) / 1000;
    const end = Date.parse(range.end_exclusive) / 1000;
    const samples = instanceHistory(result.data, "aggregate")
      .filter(point => point.time >= start && point.time < end)
      .map(point => ({
        time: point.time,
        cpu_total_percent: point.cpu,
        net_in_bytes_per_second: point.net_in,
        net_out_bytes_per_second: point.net_out,
        // The legacy stats schema describes io.io as blocks written.
        disk_blocks_written: point.disk_read,
      }));
    const data: MonthlyMetrics = { ...range, samples };
    return { ok: true as const, data };
  } catch {
    return { ok: false as const, status: 502, code: "UPSTREAM_ERROR", message: "Monthly metrics are temporarily unavailable." };
  }
}
