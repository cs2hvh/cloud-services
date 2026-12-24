import { beforeEach, describe, expect, it, vi } from "vitest";
import { reconcileLinodeInstances } from "@/lib/services/linode/reconcile";

const mocks = vi.hoisted(() => ({
  list: vi.fn(), request: vi.fn(), close: vi.fn(), client: vi.fn(),
}));
vi.mock("@/lib/services/linode/client", () => ({
  LinodeClient: { getAllPages: mocks.list, request: mocks.request },
}));
vi.mock("@/lib/supabase/server", () => ({ createServiceClient: mocks.client }));
vi.mock("@/config/billing-flow", () => ({ closeActiveBilling: mocks.close }));
vi.mock("@/lib/billing/credits", () => ({ BillingCredits: {} }));

function row(id: number, status = "running") {
  return { id, linode_id: id + 100, owner_id: "owner", status, billing_end: null as string | null,
    billing_service_id: "meter-" + id, created_at: "2025-01-01T00:00:00Z" };
}
function instance(id: number, status: string, tags = ["panel", "owner:owner"]) {
  return { id: id + 100, status, tags };
}

function storeRows(rows: ReturnType<typeof row>[]) {
  const save = {
    eq: vi.fn().mockReturnThis(), is: vi.fn().mockReturnThis(), select: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue({ data: { id: 1 } }),
  };
  const update = vi.fn(() => save);
  const gt = vi.fn().mockResolvedValue({ data: rows.slice(500) });
  const list = { eq: vi.fn().mockReturnThis(), order: vi.fn().mockReturnThis(),
    limit: vi.fn(() => ({ data: rows.slice(0, 500), gt })) };
  mocks.client.mockReturnValue({ from: () => ({ select: () => list, update }) });
  return { save, update, gt };
}

describe("scheduled recovery of interrupted power polling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.request.mockReset();
  });

  it("re-observes both stable states after a lost watcher, without replaying any commands or touching billing", async () => {
    const { save, update } = storeRows([row(1), row(2, "stopped")]);
    const stopped = instance(1, "offline");
    const running = instance(2, "running");
    mocks.list.mockResolvedValue([stopped, running]);
    mocks.request.mockResolvedValueOnce(stopped).mockResolvedValueOnce(running);

    const result = await reconcileLinodeInstances();

    expect(result).toMatchObject({ powerStateRepairs: [1, 2], powerStateDeferred: 0, powerStateErrors: 0 });
    expect(mocks.request.mock.calls.map(call => call.slice(0, 2))).toEqual([
      ["GET", "/linode/instances/101"], ["GET", "/linode/instances/102"],
    ]);
    expect(update.mock.calls).toEqual([[{ status: "stopped" }], [{ status: "running" }]]);
    expect(save.eq.mock.calls).toContainEqual(["status", "running"]);
    expect(save.eq.mock.calls).toContainEqual(["owner_id", "owner"]);
    expect(save.eq.mock.calls).toContainEqual(["linode_id", 101]);
    expect(save.is).toHaveBeenCalledWith("billing_end", null);
    expect(mocks.close).not.toHaveBeenCalled();
  });

  it("never overwrites provisioning, suspended, failed or terminal rows, or touches unowned and transient instances", async () => {
    const { update } = storeRows([
      row(1, "provisioning"), row(2, "suspended"), row(3, "failed"), row(4, "error"),
      row(5, "destroyed"), row(6), row(7), row(8), row(9), { ...row(10), billing_end: "2026-01-01" },
    ]);
    mocks.list.mockResolvedValue([
      instance(1, "running"), instance(2, "running"), instance(3, "running"), instance(4, "running"),
      instance(6, "offline", []), instance(7, "offline", ["panel", "owner:someone"]),
      instance(8, "rebooting"), instance(9, "running"),
    ]);
    expect(await reconcileLinodeInstances()).toMatchObject({ powerStateRepairs: [], orphanCandidates: 0 });
    expect(mocks.request).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(mocks.close).not.toHaveBeenCalled();
  });

  it("defers a stale snapshot, changing owner, or concurrent lifecycle operation and reports upstream failures", async () => {
    const { save, update } = storeRows([row(1), row(2), row(3), row(4)]);
    mocks.list.mockResolvedValue([1, 2, 3, 4].map(id => instance(id, "offline")));
    mocks.request.mockResolvedValueOnce(instance(1, "running"))
      .mockResolvedValueOnce(instance(2, "offline", ["panel", "owner:other"]))
      .mockResolvedValueOnce(instance(3, "offline"))
      .mockRejectedValueOnce(new Error("connection failed"));
    save.maybeSingle.mockResolvedValueOnce({ data: null });
    expect(await reconcileLinodeInstances()).toMatchObject({
      powerStateRepairs: [], powerStateDeferred: 3, powerStateErrors: 1,
    });
    expect(update).toHaveBeenCalledOnce();
    expect(mocks.close).not.toHaveBeenCalled();
  });

  it("observes the fleet visibility safety valve before making a single change", async () => {
    const { update } = storeRows([row(1), row(2), row(3), row(4)]);
    mocks.list.mockResolvedValue([instance(4, "offline")]);
    expect(await reconcileLinodeInstances()).toMatchObject({
      orphanPassAborted: true, powerStateRepairs: [], powerStateDeferred: 1,
    });
    expect(mocks.request).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(mocks.close).not.toHaveBeenCalled();
  });

  it("pages through inventory before counting untracked instances", async () => {
    const rows = Array.from({ length: 501 }, (_, i) => row(i + 1));
    const { gt } = storeRows(rows);
    mocks.list.mockResolvedValue(rows.map(item => instance(item.id, item.id === 501 ? "offline" : "running")));
    mocks.request.mockResolvedValueOnce(instance(501, "offline"));
    expect(await reconcileLinodeInstances()).toMatchObject({ trackedRows: 501, untracked: [], powerStateRepairs: [501] });
    expect(gt).toHaveBeenCalledWith("id", 500);
  });
});
