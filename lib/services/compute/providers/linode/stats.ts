import type { LinodeInstanceStats, LinodeStatSeries } from "@/lib/services/linode/types";

// This adapter is for the legacy /stats endpoint. It reports aggregate CPU
// percentages across all vCPUs, timestamps in ms, and traffic in bits/s.
// https://techdocs.akamai.com/linode-api/reference/linodes-and-metrics
// The monthly endpoint also documents samples with a single extra array
// around each timestamp/value pair. Accept that shape but never invent data.
function series(input?: readonly unknown[]) {
  const points = new Map<number, number>();
  for (const item of input ?? []) {
    if (!Array.isArray(item)) continue;
    const pair = item.length === 1 && Array.isArray(item[0]) ? item[0] : item;
    if (pair.length === 2 && Number.isSafeInteger(pair[0]) && pair[0] > 0) points.set(pair[0], pair[1]);
  }
  return points;
}

// A numeric core count preserves the current monitoring wire contract.
// For historical months the VM may have been resized. Keep the full observed
// series in aggregate CPU units, without applying today's allocation or rounding.
export function instanceHistory(data: LinodeInstanceStats["data"] | undefined, cores: number | "aggregate") {
  if (!data?.cpu?.length || (cores !== "aggregate" && (!Number.isInteger(cores) || cores < 1))) return [];
  const io = series(data.io?.io);
  function traffic(direction: "in" | "out") {
    return [data!.netv4?.[direction], data!.netv6?.[direction]]
      .filter((series): series is LinodeStatSeries => !!series?.length)
      .map(series);
  }
  const inbound = traffic("in");
  const outbound = traffic("out");
  function bytesAt(series: Map<number, number>[], time: number) {
    if (!series.length) return null;
    let bits = 0;
    for (const samples of series) {
      const value = samples.get(time);
      if (value == null || !Number.isFinite(value) || value < 0) return null;
      bits += value;
    }
    if (!Number.isFinite(bits)) return null;
    return cores === "aggregate" ? bits / 8 : Math.round(bits / 8);
  }

  // Only combine simultaneous readings. Aligning by array position can pair
  // a new CPU sample with yesterday's last network observation.
  const history = [];
  for (const [time, cpu] of series(data.cpu)) {
    const disk = io.get(time);
    const netIn = bytesAt(inbound, time);
    const netOut = bytesAt(outbound, time);
    if (!Number.isFinite(time) || time <= 0 || !Number.isFinite(cpu) || cpu < 0 ||
        disk == null || !Number.isFinite(disk) || disk < 0 || netIn == null || netOut == null) continue;
    history.push({
      time: cores === "aggregate" ? time / 1000 : Math.floor(time / 1000),
      cpu: cores === "aggregate" ? cpu : Math.min(100, Math.round(cpu / cores * 100) / 100),
      // The legacy wire key is shared with Proxmox. Here it carries
      // io.io (blocks written), which can be fractional for a time bucket.
      net_in: netIn, net_out: netOut, disk_read: disk,
      // Legacy wire fields are unsupported on these instances.
      disk_write: 0, mem_pct: 0,
    });
  }
  history.sort((a, b) => a.time - b.time);
  return cores === "aggregate" ? history : history.slice(-70);
}

// Only expose completed UTC months. Asking for the current calendar month
// instead returns a rolling 30-day window. Restrict dates to the VM lifetime
// and the 93-day monitoring window, including partial boundary months.
// https://techdocs.akamai.com/cloud-computing/docs/linodes-metrics
export function historyMonths(createdAt: string, now = Date.now()) {
  const earliest = Math.max(Date.parse(createdAt), now - 93 * 86_400_000);
  const today = new Date(now);
  const months = [];
  let end = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1);
  while (end > earliest) {
    const previous = new Date(end - 1);
    const year = previous.getUTCFullYear();
    const month = previous.getUTCMonth();
    const start = Date.UTC(year, month, 1);
    if (year >= 2000 && year <= 2037) {
      months.push({
        month: new Date(start).toISOString().slice(0, 7),
        start: new Date(Math.max(start, earliest)).toISOString(),
        end_exclusive: new Date(end).toISOString(),
      });
    }
    end = start;
  }
  return months;
}
