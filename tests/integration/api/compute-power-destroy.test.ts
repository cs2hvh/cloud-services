import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST as dashboardPower } from "@/app/api/services/compute/vms/power/route";
import { POST as publicPower } from "@/app/api/v1/compute/instances/[instanceId]/actions/route";
import { DELETE as dashboardDelete } from "@/app/api/services/compute/vms/[id]/route";
import { DELETE as publicDelete } from "@/app/api/v1/compute/instances/[instanceId]/route";

const mocks = vi.hoisted(() => ({
  maybeSingle: vi.fn(),
  power: vi.fn(),
  destroy: vi.fn(),
  email: vi.fn(),
}));
vi.mock("@/lib/api-auth", () => ({
  authenticateApiRequest: () => ({ authenticated: true, userId: "owner" }),
  getRateLimitConfig: () => ({ limit: 10, windowMs: 60000 }),
}));
vi.mock("@/lib/cooldown/userbased", () => ({ limitByUser: () => ({ allowed: true }) }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: () => ({ auth: { getUser: async () => ({ data: { user: { id: "owner" } } }) } }),
  createWorkerClient: () => ({
    from: () => ({ select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), maybeSingle: mocks.maybeSingle }),
  }),
}));
vi.mock("@/lib/services/compute/providers/linode/power", () => ({ linodePower: mocks.power }));
vi.mock("@/lib/services/compute/server-lifecycle", () => ({ destroyServer: mocks.destroy }));
vi.mock("@/lib/services/shared/service-event-email", () => ({ sendServiceEventEmail: mocks.email }));
vi.mock("@/lib/proxmox-utils", () => ({}));

const vm = { id: 8, linode_id: 91, provider: "linode", owner_id: "owner", status: "running" };
const dashboardCtx = { params: Promise.resolve({ id: "8" }) };
const apiCtx = { params: Promise.resolve({ instanceId: "8" }) };
const powerRequest = (action: string) => new NextRequest("https://example.org/", {
  method: "POST", body: JSON.stringify({ action, serverId: 8 }),
});
const deleteRequest = () => new NextRequest("https://example.org/", { method: "DELETE" });

describe("compute lifecycle HTTP contracts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.maybeSingle.mockResolvedValue({ data: vm });
  });

  it("uses 202 and the last saved state for pending shutdown in both APIs", async () => {
    mocks.power.mockResolvedValue({ ok: true, status: "running", pending: true });
    const dashboard = await dashboardPower(powerRequest("stop"));
    const api = await publicPower(powerRequest("shutdown"), apiCtx);
    expect(dashboard.status).toBe(202);
    expect(api.status).toBe(202);
    expect(await dashboard.json()).toMatchObject({ ok: true, pending: true, action: "stop", status: "running" });
    expect((await api.json()).data).toEqual({ id: 8, pending: true, action: "shutdown", status: "running" });
    expect(mocks.power.mock.calls.map(call => call[2])).toEqual(["stop", "stop"]);
  });

  it("does not dispatch either power or deletion for another customer's VM", async () => {
    mocks.maybeSingle.mockResolvedValue({ data: { ...vm, owner_id: "other" } });
    expect((await dashboardPower(powerRequest("stop"))).status).toBe(403);
    expect((await publicPower(powerRequest("shutdown"), apiCtx)).status).toBe(403);
    expect((await dashboardDelete(deleteRequest(), dashboardCtx)).status).toBe(403);
    expect((await publicDelete(deleteRequest(), apiCtx)).status).toBe(403);
    expect(mocks.power).not.toHaveBeenCalled();
    expect(mocks.destroy).not.toHaveBeenCalled();
  });

  it("does not announce unconfirmed deletion or expose provider errors", async () => {
    mocks.destroy.mockResolvedValue({ success: false, providerFailed: true, message: "internal provider error" });
    const dashboard = await dashboardDelete(deleteRequest(), dashboardCtx);
    const api = await publicDelete(deleteRequest(), apiCtx);
    expect(dashboard.status).toBe(502);
    expect(api.status).toBe(502);
    expect(await dashboard.text()).not.toContain("internal provider error");
    expect(await api.text()).not.toContain("internal provider error");
    expect(mocks.email).not.toHaveBeenCalled();
  });

  it("both customer routes opt into protection and report the conflict", async () => {
    mocks.destroy.mockResolvedValue({ success: false, guardError: "DELETE_PROTECTED", message: "Protected." });
    const dashboard = await dashboardDelete(deleteRequest(), dashboardCtx);
    const api = await publicDelete(deleteRequest(), apiCtx);
    expect(dashboard.status).toBe(409);
    expect(api.status).toBe(409);
    expect((await dashboard.json()).code).toBe("DELETE_PROTECTED");
    expect((await api.json()).error).toBe("DELETE_PROTECTED");
    expect(mocks.destroy.mock.calls).toEqual([
      [8, { customerId: "owner" }], [8, { customerId: "owner" }],
    ]);
    expect(mocks.email).not.toHaveBeenCalled();
  });

  it("reports deferred cleanup after confirmed deletion", async () => {
    mocks.destroy.mockResolvedValue({ success: true, cleanupPending: true, message: "Record cleanup pending." });
    const dashboard = await dashboardDelete(deleteRequest(), dashboardCtx);
    const api = await publicDelete(deleteRequest(), apiCtx);
    expect(await dashboard.json()).toMatchObject({ ok: true, cleanupPending: true });
    expect((await api.json()).data).toMatchObject({ deleted: true, cleanup_pending: true });
    expect(mocks.email).toHaveBeenCalledOnce();
  });
});
