import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/services/compute/vms/[id]/network/route";

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(), from: vi.fn(), eq: vi.fn(), maybeSingle: vi.fn(),
  network: vi.fn(), limit: vi.fn(),
}));
vi.mock("@/lib/cooldown/userbased", () => ({ limitByUser: mocks.limit }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: () => ({ auth: { getUser: mocks.getUser } }),
  createWorkerClient: () => ({ from: mocks.from }),
}));
vi.mock("@/lib/services/compute/providers/linode/network", () => ({ readInstanceNetwork: mocks.network }));

function read(id = "7") {
  return GET(new Request("https://example.org"), { params: Promise.resolve({ id }) });
}

describe("VM network route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getUser.mockResolvedValue({ data: { user: { id: "user" } } });
    mocks.limit.mockResolvedValue({ allowed: true });
    mocks.from.mockReturnValue({ select: vi.fn().mockReturnThis(), eq: mocks.eq.mockReturnThis(), maybeSingle: mocks.maybeSingle });
    mocks.maybeSingle.mockResolvedValue({ data: { provider: "linode", linode_id: 52 } });
    mocks.network.mockResolvedValue({ addresses: [], transfer_used_bytes: null });
  });

  it("looks up the owned VM and returns partial data without caching", async () => {
    const response = await read();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(mocks.eq.mock.calls).toEqual([["id", 7], ["owner_id", "user"]]);
    expect(mocks.network).toHaveBeenCalledWith(52);
    expect(await response.json()).toMatchObject({ ok: true, data: { addresses: [] } });
  });

  it("avoids provider calls on invalid, signed-out or rate-limited requests", async () => {
    expect((await read("7a")).status).toBe(400);
    mocks.getUser.mockResolvedValueOnce({ data: { user: null } });
    expect((await read()).status).toBe(401);
    mocks.limit.mockResolvedValueOnce({ allowed: false });
    expect((await read()).status).toBe(429);
    expect(mocks.network).not.toHaveBeenCalled();
  });

  it("does not query a missing or legacy instance upstream", async () => {
    mocks.maybeSingle.mockResolvedValueOnce({ data: null }).mockResolvedValueOnce({ data: { provider: "proxmox" } });
    expect((await read()).status).toBe(404);
    expect((await read()).status).toBe(422);
    expect(mocks.network).not.toHaveBeenCalled();
  });

  it("reports provider downtime when both reads failed", async () => {
    mocks.network.mockResolvedValue({ addresses: null, transfer_used_bytes: null });
    expect((await read()).status).toBe(502);
  });
});
