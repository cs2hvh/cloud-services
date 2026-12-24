import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { recoverComputeOperations, restoreCompleted } from "@/lib/billing/compute-recovery";

const mocks = vi.hoisted(() => ({ request: vi.fn(), release: vi.fn(), rerate: vi.fn(), acquire: vi.fn() }));
vi.mock("@/lib/services/linode/client", () => ({ LinodeClient: { request: mocks.request } }));
vi.mock("@/lib/services/compute/mutation-lock", () => ({
  acquireVmMutation: mocks.acquire, VmLockError: class extends Error {},
}));
vi.mock("@/lib/billing/credits", () => ({ BillingCredits: { rerateActiveCompute: mocks.rerate } }));

const started = "2026-09-01T00:10:00Z";
const intent = { server_id: 41, owner_id: "owner", instance_id: 111, kind: "resizing" as const,
  started_key: started, expected_type: "target", service_id: "service", backup_id: "75",
  resize: { type:"target",hourly:0.04,monthly:28.8,backupsHourly:0.01,plan:{vcpus:2,memoryMB:4096,diskGB:80,class:"standard"} } };
const live = { id:111, tags:["panel","owner:owner"], region:"r1", type:"target", status:"running",
  ipv4:["192.0.2.3"], backups:{enabled:true}, specs:{vcpus:2,memory:4096} };

function fixture(kind = "resizing", metered = true) {
  const maybeSingle = vi.fn().mockResolvedValueOnce({ data: {
    location:"r1", hourly_cost:0.02, details:{provisioning:{started_at:started,resize:{hourly:0.0001}}} } })
    .mockResolvedValueOnce({ data:metered ? {id:"active"} : null }).mockResolvedValueOnce({ data:{id:41} });
  const query = { schema:vi.fn().mockReturnThis(),from:vi.fn().mockReturnThis(),order:vi.fn().mockReturnThis(),
    lt:vi.fn().mockReturnThis(),limit:vi.fn().mockResolvedValue({ data:[{...intent,kind}] }),
    eq:vi.fn().mockReturnThis(),is:vi.fn().mockReturnThis(),select:vi.fn().mockReturnThis(),
    update:vi.fn().mockReturnThis(),maybeSingle };
  const run = () => recoverComputeOperations(query as unknown as SupabaseClient, Date.now() + 100000);
  return { run,query };
}

describe("recovery of interrupted instance operations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.acquire.mockResolvedValue({release:mocks.release});
    mocks.request.mockResolvedValue(live);
  });
  it("confirms a resize under the lease using the server-side frozen quote", async () => {
    const {run,query} = fixture();
    expect(await run()).toMatchObject({repaired:1});
    expect(mocks.acquire).toHaveBeenCalledWith(41,"recovery",180);
    expect(query.update).toHaveBeenCalledWith(expect.objectContaining({hourly_cost:0.04,plan_slug:"linode:target"}));
    expect(query.eq.mock.calls).toContainEqual(["details->provisioning->>started_at",started]);
    expect(mocks.rerate).toHaveBeenCalledWith({serviceId:"service",hourlyRate:0.04});
    expect(mocks.release).toHaveBeenCalledOnce();
  });
  it("leaves a missing meter for review without issuing a new payment or provider command", async () => {
    const {run,query} = fixture("allocating",false);
    expect(await run()).toMatchObject({review:1});
    expect(mocks.request).not.toHaveBeenCalled();
    expect(query.update.mock.calls).toEqual([[{ last_checked_at: expect.any(String) }]]);
  });
  it("completes an already metered running instance and flags its hold for verification", async () => {
    const {run,query} = fixture("allocating");
    expect(await run()).toMatchObject({repaired:1,holdsToVerify:1});
    expect(query.update).toHaveBeenCalledWith(expect.objectContaining({ip:"192.0.2.3",status:"running"}));
    expect(mocks.rerate).not.toHaveBeenCalled();
  });
  it("does not apply rates to a stale old plan", async () => {
    mocks.request.mockResolvedValueOnce({...live,type:"old"});
    expect(await fixture().run()).toMatchObject({review:1});
    expect(mocks.rerate).not.toHaveBeenCalled();
  });
  it("requires one successful restore matching the VM, start time and backup", async () => {
    const event = {action:"backups_restore", status:"finished", created:started,
      entity:{id:111,type:"linode"},secondary_entity:{id:75}};
    expect(restoreCompleted([{...event,secondary_entity:{id:12}}],intent)).toBe(false);
    expect(restoreCompleted([event,event],intent)).toBe(false);
    expect(restoreCompleted([{...event,created:"2025-09-01T00:00:00Z"}],intent)).toBe(false);
    mocks.request.mockResolvedValueOnce(live).mockResolvedValueOnce({data:[event]});
    expect(await fixture("restoring").run()).toMatchObject({repaired:1});
    expect(mocks.request.mock.calls.every(call => call[0] === "GET")).toBe(true);
  });
});
