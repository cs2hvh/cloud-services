import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpenAPIRegistry, OpenApiGeneratorV3 } from "@asteasolutions/zod-to-openapi";
import { GET as dashboard } from "@/app/api/services/compute/vms/[id]/metrics-history/route";
import { GET as publicApi } from "@/app/api/v1/compute/instances/[instanceId]/metrics-history/route";
import { registerComputePaths } from "@/lib/openapi/paths/compute";

const mocks = vi.hoisted(() => ({
  request: vi.fn(), monitor: vi.fn(), user: vi.fn(), key: vi.fn(), limit: vi.fn(), server: vi.fn(),
}));
vi.mock("@/lib/services/linode/client", () => ({ LinodeClient: { request: mocks.request } }));
vi.mock("@/lib/services/compute/providers/linode/observability", () => ({ monitorSamples: mocks.monitor }));
vi.mock("@/lib/cooldown/userbased", () => ({ limitByUser: mocks.limit }));
vi.mock("@/lib/api-auth", () => ({
  authenticateApiRequest: mocks.key, getRateLimitConfig: () => ({ limit: 10, windowMs: 60000 }),
}));
vi.mock("@/lib/supabase/server", () => ({
  createClient: () => ({ auth: { getUser: mocks.user } }),
  createWorkerClient: () => ({
    from: () => ({ select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), maybeSingle: mocks.server }),
  }),
}));

const path = "/api/v1/compute/instances/{instanceId}/metrics-history";
const now = Date.parse("2026-04-20T00:00:00Z");
const created = "2026-03-10T01:01:30.025Z";
const report = { month: "2026-03", start: created, end_exclusive: "2026-04-01T00:00:00.000Z" };
const server = { owner_id: "owner", provider: "linode", linode_id: 70, created_at: created };
const time = Date.parse("2026-03-10T02:00:00Z") / 1000;
const measured = { time, cpu: 42.125, disk_iops: 0.25, net_in: 0, net_out: 108.125 };
const monitorReport = {
  ...report, source: "monitor",
  samples: [{ time, cpu_percent: 42.125, disk_iops: 0.25, net_in_bytes_per_second: 0, net_out_bytes_per_second: 108.125 }],
};
function get(api: boolean, query = "month=2026-03") {
  const request = new NextRequest("https://example.org/metrics-history?" + query);
  return api ? publicApi(request, { params: Promise.resolve({ instanceId: "8" }) })
    : dashboard(request, { params: Promise.resolve({ id: "8" }) });
}

function legacy(ms: number) {
  return { data: {
    cpu: [[[ms, 211.25]]], io: { io: [[ms, 0.125]] },
    netv4: { in: [[ms, 18]], out: [[ms, 0]] },
  } };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(Date, "now").mockReturnValue(now);
  mocks.limit.mockResolvedValue({ allowed: true });
  mocks.key.mockResolvedValue({ authenticated: true, userId: "owner" });
  mocks.user.mockResolvedValue({ data: { user: { id: "owner" } } });
  mocks.server.mockResolvedValue({ data: server });
  mocks.request.mockResolvedValue({ data: { cpu: [] } });
  mocks.monitor.mockResolvedValue([measured]);
});
afterEach(() => vi.restoreAllMocks());

describe.each([false, true])("monthly metrics (public API: %s)", api => {
  it("preserves the exact legacy aggregate units and skips Monitor on usable samples", async () => {
    mocks.request.mockResolvedValue(legacy(time * 1000 + 250));
    const response = await get(api);
    expect(response.status).toBe(200);
    expect(mocks.request).toHaveBeenCalledWith("GET", "/linode/instances/70/stats/2026/3",
      undefined, { timeout: 12000, retry: false });
    const data = { ...report, samples: [{
      time: time + 0.25, cpu_total_percent: 211.25, disk_blocks_written: 0.125,
      net_in_bytes_per_second: 2.25, net_out_bytes_per_second: 0,
    }] };
    expect(await response.json()).toEqual(api ? { data } : { ok: true, data });
    expect(mocks.monitor).not.toHaveBeenCalled();
  });

  it("uses Monitor for empty, malformed, failed and out-of-window legacy responses", async () => {
    mocks.request.mockResolvedValueOnce({ data: { cpu: [] } })
      .mockResolvedValueOnce({ data: {} })
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce(legacy(Date.parse(created) - 1));
    for (let i = 0; i < 4; i++) {
      const response = await get(api);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect((await response.json()).data).toEqual(monitorReport);
    }
    expect(mocks.monitor).toHaveBeenCalledTimes(4);
    expect(mocks.monitor).toHaveBeenCalledWith(70, {
      month: { start: Date.parse(created), end: Date.parse(report.end_exclusive) },
      since: Date.parse(created),
    });
  });

  it("includes only complete, finite, in-range Monitor samples without discarding zero", async () => {
    mocks.monitor.mockResolvedValue([
      { ...measured, time: Math.floor(Date.parse(created) / 1000) }, { ...measured, net_in: null },
      { ...measured, net_out: null }, { ...measured, disk_iops: null }, { ...measured, disk_iops: -1 },
      { ...measured, cpu: 101 }, { ...measured, cpu: Number.NaN }, { ...measured, net_out: Infinity },
      measured, { ...measured, time: Date.parse(report.end_exclusive) / 1000 },
    ]);
    expect((await (await get(api)).json()).data).toEqual(monitorReport);
  });

  it("preserves the distinction between an empty report and an upstream error", async () => {
    mocks.monitor.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("internal cause"));
    expect((await (await get(api)).json()).data).toEqual({ ...report, samples: [] });
    mocks.request.mockRejectedValueOnce(new Error("internal cause"));
    const failed = await get(api);
    expect(failed.status).toBe(502);
    expect(await failed.text()).not.toContain("internal cause");
  });

  it("enforces completed UTC months, server lifetime, supported provider and ownership before either read", async () => {
    for (const query of ["", "month=2026-04", "month=2026-02", "month=2026-03&month=2026-03"]) {
      expect((await get(api, query)).status).toBe(400);
    }
    mocks.server.mockResolvedValueOnce({ data: { ...server, provider: "proxmox" } });
    expect((await get(api)).status).toBe(422);
    mocks.server.mockResolvedValueOnce({ data: { ...server, owner_id: "other" } });
    expect((await get(api)).status).toBe(api ? 403 : 404);
    mocks.limit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 3 });
    expect((await get(api)).status).toBe(429);
    expect(mocks.monitor).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("clips a partial boundary month to the start of the retention window", async () => {
    const old = "2024-01-01T00:00:00Z";
    mocks.server.mockResolvedValue({ data: { ...server, created_at: old } });
    const earliest = now - 93 * 86_400_000;
    mocks.monitor.mockResolvedValue([{ ...measured, time: earliest / 1000 }]);
    expect((await get(api, "month=2025-12")).status).toBe(400);
    const response = await get(api, "month=2026-01");
    expect((await response.json()).data).toMatchObject({ source: "monitor", start: new Date(earliest).toISOString() });
    expect(mocks.monitor).toHaveBeenCalledExactlyOnceWith(70, {
      month: { start: earliest, end: Date.UTC(2026, 1, 1) }, since: Date.parse(old),
    });
  });
});

it("publishes separate monthly report shapes with the mode-specific units", () => {
  const registry = new OpenAPIRegistry();
  registerComputePaths(registry);
  const spec = new OpenApiGeneratorV3(registry.definitions).generateDocument({
    openapi: "3.0.3", info: { title: "Compute", version: "1" },
  });
  const response = JSON.stringify(spec.paths[path]?.get?.responses["200"]);
  for (const key of ["cpu_total_percent", "disk_blocks_written", "source", "monitor", "cpu_percent", "disk_iops"]) {
    expect(response).toContain(`"${key}"`);
  }
});
