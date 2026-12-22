import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, PUT } from "@/app/api/services/compute/vms/[id]/deletion-protection/route";

const mocks = vi.hoisted(() => ({
  client: vi.fn(), getUser: vi.fn(), audit: vi.fn(),
}));
vi.mock("@/lib/cooldown/userbased", () => ({ limitByUser: () => ({ allowed: true }) }));
vi.mock("@/lib/audit", () => ({ AuditLogService: { create: mocks.audit } }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: () => ({ auth: { getUser: mocks.getUser } }),
  createWorkerClient: mocks.client,
}));

const context = { params: Promise.resolve({ id: "5" }) };
const url = "https://example.org/api/services/compute/vms/5/deletion-protection";
const write = (body: unknown) => PUT(new Request(url, { method: "PUT", body: JSON.stringify(body) }), context);
const revision = "6f4decd8-cf9f-4bbc-9083-47d090f80d63";
const query = {
  update: vi.fn().mockReturnThis(), select: vi.fn().mockReturnThis(), is: vi.fn().mockReturnThis(),
  eq: vi.fn().mockReturnThis(), maybeSingle: vi.fn(),
};

describe("deletion protection toggle", () => {
  beforeEach(() => {
    vi.stubEnv("VM_DELETION_PROTECTION", "on");
    vi.clearAllMocks();
    mocks.client.mockReturnValue({ from: () => query });
    mocks.getUser.mockResolvedValue({ data: { user: { id: "owner" } } });
    mocks.audit.mockResolvedValue(undefined);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("confirms the stored revision only after a guarded update", async () => {
    query.maybeSingle.mockImplementationOnce(async () => ({
      data: { customer_delete_protection: query.update.mock.calls[0][0].customer_delete_protection, customer_delete_started_at: null },
    }));
    const response = await write({ enabled: true });
    expect(response.status).toBe(200);
    expect((await response.json()).enabled).toBe(true);
    expect(query.eq).toHaveBeenCalledWith("owner_id", "owner");
    expect(query.is).toHaveBeenCalledWith("customer_delete_started_at", null);
    expect(query.is).toHaveBeenCalledWith("customer_delete_protection", null);
    expect(mocks.audit).toHaveBeenCalledOnce();
  });

  it("requires the current revision and server name when disabling", async () => {
    expect((await write({ enabled: false })).status).toBe(400);
    query.maybeSingle.mockResolvedValueOnce({ data: null });
    expect((await write({ enabled: false, revision, confirm: "wrong-name" })).status).toBe(409);
    expect(query.eq).toHaveBeenCalledWith("name", "wrong-name");
    expect(query.eq).toHaveBeenCalledWith("customer_delete_protection", revision);
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("does not advertise protection on interrupted writes or missing schema", async () => {
    query.maybeSingle.mockResolvedValueOnce({ data: null }).mockResolvedValueOnce({ error: { code: "42703" } });
    expect((await write({ enabled: true })).status).toBe(409);
    expect((await GET(new Request(url), context)).status).toBe(503);
  });

  it("keeps existing protection visible but refuses new opt-ins before rollout", async () => {
    vi.stubEnv("VM_DELETION_PROTECTION", "off");
    query.maybeSingle.mockResolvedValueOnce({ data: { customer_delete_protection: revision, customer_delete_started_at: null } });
    expect(await (await GET(new Request(url), context)).json()).toMatchObject({ enabled: true, canEnable: false });
    expect((await write({ enabled: true })).status).toBe(503);
    expect(query.update).not.toHaveBeenCalled();
  });
});
