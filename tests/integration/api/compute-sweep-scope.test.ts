import { afterEach, describe, expect, it, vi } from "vitest";

// The command is normally invoked by systemd. All imports below see only
// this in-memory client and a non-routable test URL.
const mocks = vi.hoisted(() => ({ createClient: vi.fn() }));
vi.mock("@supabase/supabase-js", () => ({ createClient: mocks.createClient }));

const originalArgs = process.argv;
const originalExitCode = process.exitCode;
afterEach(() => {
  process.argv = originalArgs;
  process.exitCode = originalExitCode;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

async function run(args: string[], started: string[], historyError = false) {
  const rpc = vi.fn(async (name: string, _args: unknown) => ({ data: name === "charge_service_hour" ? "charged" : [] }));
  const insert = vi.fn(async () => ({ error: null }));
  const versions = started.map((started_at, i) => ({
    meter_id: "m" + i, service_id: String(i), plan_key: "old", units: 1, meter_started_at: started_at,
    valid_from: started_at, valid_to: "2026-10-15T11:00:00Z", user_id: "customer",
    hourly_cost: 0.022, resource_status: "running", meter_status: "active",
  }));
  const history = {
    order: vi.fn().mockReturnThis(),
    range: vi.fn().mockResolvedValue(historyError
      ? { error: { code: "P0001", message: "History unavailable" } }
      : { data: versions }),
  };
  const rows: Record<string, unknown[]> = {
    service_meters: started.map((started_at, i) => ({
      service_type: "compute", service_id: String(i), plan_key: "*", units: 1, started_at, user_id: "customer",
    })),
    servers: started.map((_,i) => ({ billing_service_id: String(i), status: "running", hourly_cost: 0.05 })),
    service_pricing: [{ service_type: "compute", plan_key: "*", rate_model: "markup" }],
  };
  mocks.createClient.mockReturnValue({
    schema() { return this; },
    rpc(name: string, params: unknown) {
      return name === "compute_hour_intervals" ? history : rpc(name, params);
    },
    from(name: string) {
      const chain = { data: rows[name] || [], error: null, insert } as Record<string, unknown>;
      for (const key of ["select","lte","or","eq","order","is","range","in"]) chain[key] = () => chain;
      chain.neq = () => { chain.data = []; return chain; };
      return chain;
    },
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.stubEnv("SUPABASE_URL", "https://invalid.example");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "fixture-only");
  vi.stubEnv("INFERENCE_SETTLEMENT", "on");
  process.argv = ["node", "sweep.ts", "--period", "2026-10-15T09:00:00Z", "--apply", ...args];
  process.exitCode = undefined;
  await import("@/scripts/billing/sweep");
  await vi.waitFor(() => expect(process.exitCode).toBe(historyError ? 1 : 0));
  return { rpc, insert };
}

describe("compute-only billing repair", () => {
  it("charges only eligible VM hours, with no inference or watchdog side effects", async () => {
    const { rpc, insert } = await run(["--service", "compute"], ["2026-10-15T09:01:00Z", "2026-10-15T10:05:00Z"]);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith("charge_service_hour", expect.objectContaining({
      p_service_id: "0", p_plan_key: "old", p_upstream_cost: 0.022,
    }));
    expect(insert).not.toHaveBeenCalled();
  });
  it("refuses to price a historical VM with today's state when history is missing", async () => {
    const { rpc, insert } = await run(["--service", "compute"], ["2026-10-15T09:01:00Z"], true);
    expect(rpc).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
  });
  it("does nothing for an empty filtered meter set", async () => {
    const { rpc, insert } = await run(["--service", "compute"], []);
    expect(rpc).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
  });
  it("keeps normal unfiltered settlement and heartbeat even with no open meters", async () => {
    const { rpc, insert } = await run([], []);
    expect(rpc).toHaveBeenCalledWith("settle_inference_usage", { p_apply: true });
    expect(insert).toHaveBeenCalledTimes(1);
  });
});
