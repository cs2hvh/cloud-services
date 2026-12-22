import { describe, expect, it } from "vitest";
import type { LinodeInstanceStats, LinodeStatSeries } from "@/lib/services/linode/types";
import { instanceHistory } from "@/lib/services/compute/providers/linode/stats";

function series(value: number): LinodeStatSeries {
  return [[5000, value]];
}

function observations(): LinodeInstanceStats["data"] {
  return {
    cpu: series(200),
    io: { io: series(6), swap: [] },
    netv4: { in: series(80), out: series(32), private_in: [], private_out: [] },
    netv6: { in: series(16), out: series(0), private_in: [], private_out: [] },
  };
}

describe("instance telemetry", () => {
  it("normalizes CPU per vCPU, combines public IP families and converts units once", () => {
    expect(instanceHistory(observations(), 4)).toEqual([{
      time: 5, cpu: 50, net_in: 12, net_out: 4, disk_read: 6, disk_write: 0, mem_pct: 0,
    }]);
  });

  it("keeps real zeroes and omits incomplete time buckets", () => {
    const data = observations();
    data.netv6.in = [];
    data.netv4.in = series(0);
    data.cpu.push([10000, 300]);
    expect(instanceHistory(data, 4)).toMatchObject([{ time: 5, net_in: 0 }]);
    data.io.io = [[10000, 10]];
    expect(instanceHistory(data, 4)).toEqual([]);
    expect(instanceHistory(undefined, 4)).toEqual([]);
  });
});
