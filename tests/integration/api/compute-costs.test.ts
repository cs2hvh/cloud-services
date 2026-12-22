import { beforeEach, describe, expect, it, vi } from "vitest";
import { computeCostSummary } from "@/lib/billing/compute-costs";
import { GET } from "@/app/api/admin/linode/costs/route";

const mocks = vi.hoisted(() => ({ auth: vi.fn(), client: vi.fn() }));
vi.mock("@/lib/supabase/auth", () => ({ requireAdmin: mocks.auth }));
vi.mock("@/lib/supabase/server", () => ({ createServiceClient: mocks.client }));

const vm = { location: "us-east", plan_slug: "linode:fast", status: "stopped",
  billing_service_id: "private-meter", hourly_cost: 0.05, backups_enabled: true };
const plan = { id: "fast", hourly_usd: 0.02, backups_hourly_usd: 0.01,
  region_prices: [{ id:"us-east", hourly:0.03 }], synced_at: "2026-12-18T09:00:00Z" };
const open = new Set(["private-meter"]);

describe("operator compute costs", () => {
  beforeEach(() => { vi.clearAllMocks(); });
  it("denies nonoperators before reading data", async () => {
    mocks.auth.mockResolvedValue({ok:false});
    expect((await GET()).status).toBe(403);
    expect(mocks.client).not.toHaveBeenCalled();
  });
  it("includes allocated stopped VM, regional rates and backup estimate without identifiers", async () => {
    mocks.auth.mockResolvedValue({ok:true});
    const tables: Record<string, unknown[]> = { servers:[vm], linode_types:[plan], service_meters:[{service_id:"private-meter"}] };
    const db = { schema: vi.fn().mockReturnThis(), from: (key: string) => ({
      select:vi.fn().mockReturnThis(), is:vi.fn().mockReturnThis(), order:vi.fn().mockReturnThis(), eq:vi.fn().mockReturnThis(),
      range: async () => ({data: tables[key]}),
    }) };
    mocks.client.mockResolvedValue(db);
    const body = await (await GET()).json();
    expect(body.summary).toMatchObject({matched:1,estimated_margin_pct:20,
      hourly:{quoted_usd:0.05,estimated_cost_usd:0.04,estimated_gross_profit_usd:0.01}});
    expect(JSON.stringify(body)).not.toContain("private-meter");
  });
  it("uses the regional backup rate when estimating margin", () => {
    const withBackup = { ...plan, region_prices: [{ id: "us-east", hourly: 0.03, backups_hourly: 0.02 }] };
    expect(computeCostSummary([vm], [withBackup], open).hourly).toMatchObject({
      estimated_cost_usd: 0.05, estimated_gross_profit_usd: 0,
    });
  });
  it("never projects a margin on missing catalog data or missing meters", () => {
    expect(computeCostSummary([vm],[],open)).toMatchObject({hourly:null,unknown_price:1});
    expect(computeCostSummary([vm],[plan],new Set())).toMatchObject({monthly:null,missing_meter:1});
    expect(computeCostSummary([{...vm,hourly_cost:0.01}],[plan],open)).toMatchObject({negative_margin:1});
  });
});
