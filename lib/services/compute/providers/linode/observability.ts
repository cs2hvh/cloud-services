import axios from "axios";
import { LinodeClient } from "@/lib/services/linode/client";

// https://techdocs.akamai.com/linode-api/reference/linodes-and-metrics
// Monitor v2 uses a separate origin and a VM-specific credential.
const endpoint = "https://monitor-api.linode.com/v2/monitor/services/linode/metrics";
const cpu = "vm_cpu_usage_pct";
const disk = "vm_disk_io_rate_iops";
const traffic = "vm_network_traffic_rate_kbps";
const interval = 300_000;
type Matrix = {
  status: string;
  isPartial: boolean;
  data?: {
    resultType: string;
    result: Array<{ metric: { entity_id: string | number; metric_name: string }; values: unknown[] }>;
  };
};
type Options = { now?: number; since?: number; cpuOnly?: boolean; month?: { start: number; end: number } };

function readings(body: Matrix, id: number, metric: string, lower: number, upper: number) {
  const points = new Map<number, number>();
  if (body?.status !== "success" || body.isPartial !== false || body.data?.resultType !== "matrix" ||
      !Array.isArray(body.data.result)) return points;
  const rows = body.data.result.filter(row => row?.metric?.metric_name === "avg_" + metric);
  if (rows.length !== 1 || String(rows[0].metric.entity_id) !== String(id) || !Array.isArray(rows[0].values)) return points;
  for (const pair of rows[0].values) {
    if (!Array.isArray(pair) || pair.length !== 2) continue;
    const [time, raw] = pair;
    // Missing buckets arrive as null, whereas a measured zero arrives as "0".
    if (!Number.isSafeInteger(time) || time < lower || time > upper ||
        !(typeof raw === "number" || (typeof raw === "string" && /^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(raw)))) continue;
    const value = Number(raw);
    if (Number.isFinite(value) && value >= 0 && (metric !== cpu || value <= 100)) points.set(time, value);
  }
  return points;
}

export type MonitorSample = {
  time: number;
  cpu: number;
  disk_iops: number | null;
  net_in: number | null;
  net_out: number | null;
};

export async function monitorSamples(id: number, options: Options = {}): Promise<MonitorSample[]> {
  // Keep custom/proxy installations self-contained. Never forward their tokens.
  const base = (process.env.LINODE_API_URL || "https://api.linode.com/v4").replace(/\/+$/, "");
  if (!Number.isSafeInteger(id) || id < 1 || base !== "https://api.linode.com/v4") return [];
  const end = options.month?.end ?? Math.floor((options.now ?? Date.now()) / interval) * interval;
  const start = options.month?.start ?? end - (options.cpuOnly ? 6 : 72) * interval;
  const lower = Math.max(options.since ?? 0, start) / 1000;
  const upper = end / 1000;
  if (![lower, upper].every(Number.isFinite) || lower > upper || end <= start || end - start > 31 * 86_400_000) return [];
  const iso = (time: number) => new Date(time).toISOString().slice(0, 19) + "Z";
  try {
    const { token } = await LinodeClient.request<{ token: string }>("POST", "/monitor/services/linode/token",
      { entity_ids: [id] }, { timeout: 3500, maxRedirects: 0, retry: false });
    if (typeof token !== "string" || !token.trim()) return [];
    async function query(names: string[], pattern?: string) {
      const response = await axios.post<Matrix>(endpoint, {
        entity_ids: [id], group_by: ["entity_id"],
        absolute_time_duration: { start: iso(start), end: iso(end) },
        time_granularity: options.month ? { unit: "hr", value: 1 } : { unit: "min", value: 5 },
        metrics: names.map(name => ({ name, aggregate_function: "avg" })),
        ...(pattern && { filters: [{ dimension_label: "pattern", operator: "in", value: pattern }] }),
      }, { headers: { Authorization: "Bearer " + token }, maxRedirects: 0, timeout: 5000, maxContentLength: 2_000_000 });
      return response.data;
    }
    const network = async (pattern: string) => {
      if (options.cpuOnly) return new Map<number, number>();
      return query([traffic], pattern).then(body => readings(body, id, traffic, lower, upper))
        .catch(() => new Map<number, number>());
    };
    const [primary, incoming, outgoing] = await Promise.all([
      query(options.cpuOnly ? [cpu] : [cpu, disk]),
      network("publicin,privatein"), network("publicout,privateout"),
    ]);
    const processors = readings(primary, id, cpu, lower, upper);
    const operations = readings(primary, id, disk, lower, upper);
    function bytes(kbps?: number) {
      return kbps != null && Number.isFinite(kbps * 125) ? kbps * 125 : null;
    }
    // Monitor normalizes CPU across all cores. Match only identical UTC buckets.
    return Array.from(processors, ([time, usage]) => ({
      time, cpu: usage, disk_iops: operations.get(time) ?? null,
      net_in: bytes(incoming.get(time)), net_out: bytes(outgoing.get(time)),
    })).sort((a, b) => a.time - b.time);
  } catch {
    // Never expose a scoped credential or raw provider error to callers.
    return [];
  }
}
