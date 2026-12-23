import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { handleLinodeCreate } from "@/lib/services/compute/providers/linode/create";

const mock = vi.hoisted(() => ({
  after: vi.fn(), get: vi.fn(), post: vi.fn(), reserve: vi.fn(), release: vi.fn(), settle: vi.fn(),
  poll: vi.fn(), notify: vi.fn(), email: vi.fn(), destroy: vi.fn(), catalog: vi.fn(),
}));
vi.mock("next/server", () => ({ after: mock.after }));
vi.mock("@/lib/services/linode/client", () => ({ LinodeClient: { get: mock.get, post: mock.post } }));
vi.mock("@/lib/admin/platform-settings", () => ({ getLinodeDeployEnabled: async () => true }));
vi.mock("@/config/billing-flow", () => ({
  reserveProvision: mock.reserve, releaseProvision: mock.release, settleProvision: mock.settle,
}));
vi.mock("@/lib/billing/credits", () => ({ BillingCredits: { addActiveCompute: vi.fn() } }));
vi.mock("@/lib/billing/meters", () => ({ normalizePlanKey: (v: string) => v.replace(/^linode:/, "") }));
vi.mock("@/lib/services/compute/server-lifecycle", () => ({ destroyServer: mock.destroy }));
vi.mock("@/lib/services/compute/providers/linode/lifecycle", () => ({ pollLinodeInstance: mock.poll, deleteLinodeInstance: vi.fn() }));
vi.mock("@/lib/services/shared/service-event-email", () => ({ sendServiceEventEmail: mock.email }));
vi.mock("@/lib/notifications/service", () => ({
  NotificationService: { create: mock.notify }, createServiceNotification: (v: unknown) => v,
}));
vi.mock("@/lib/pricing/linode-catalog", async (original) => ({
  ...await original<typeof import("@/lib/pricing/linode-catalog")>(), getLinodeCatalog: mock.catalog,
}));

const catalog = () => ({
  regions: [{ id: "us-east", status: "ok", capabilities: ["Metadata", "Disk Encryption", "Backups"] }],
  images: [{ id: "linode/debian12", label: "Debian 12", sizeMB: 2400 }],
  plans: [{ id: "g6-1", label: "Shared", class: "standard", listHourlyUSD: 0.008, regionPrices: [],
    backupsHourlyUSD: 0.002, markupPct: 1, floorPerHourUSD: 0, memoryMB: 1024, vcpus: 1, diskGB: 25 }],
  regionsWithAvailabilityData: new Set(), availability: new Map(),
});
const query = {
  insert: vi.fn().mockReturnThis(), select: vi.fn().mockReturnThis(), update: vi.fn().mockReturnThis(),
  eq: vi.fn().mockReturnThis(), in: vi.fn().mockReturnThis(), single: vi.fn(), maybeSingle: vi.fn(),
};
const restored = { image: undefined, root_pass: undefined, backup_source: { server_id: 9, backup_id: 14 } };
const source = { id: 1001, region: "us-east", tags: ["panel", "owner:customer"], status: "running",
  backups: { enabled: true, available: true }, specs: { vcpus: 1, memory: 1024, disk: 25600 } };
const point = { id: 14, type: "auto", status: "successful", available: true, region: "us-east",
  created: "2026-01-01T00:00:00", finished: "2026-01-01T00:05:00", disks: [{ size: 22000 }, { size: 512 }] };
function selectSource() {
  query.maybeSingle.mockResolvedValueOnce({ data: { linode_id: 1001, location: "us-east" } });
}
function create(overrides: Record<string, unknown> = {}) {
  return handleLinodeCreate({
    user: { id: "customer" },
    body: {
      type: "g6-1", region: "us-east", image: "linode/debian12", label: "web-01",
      root_pass: "test-example-912", ...overrides,
    },
    supabase: { from: () => query } as unknown as SupabaseClient, idempComplete: null,
  });
}
describe("VM deploy preflight and settlement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mock.catalog.mockResolvedValue(catalog());
    mock.get.mockResolvedValue({ is_public: true, capabilities: ["cloud-init"] });
    mock.post.mockResolvedValue({ id: 305, ipv4: ["192.0.2.10"] });
    mock.reserve.mockResolvedValue({ ok: true, reservation: { userId: "customer", reserved: 0.008 } });
    mock.settle.mockResolvedValue(undefined);
    mock.release.mockResolvedValue(undefined);
    mock.destroy.mockResolvedValue({ success: true });
    mock.notify.mockResolvedValue(undefined);
    mock.poll.mockResolvedValue({ ok: true, instance: { ipv4: ["192.0.2.10"] } });
    query.single.mockResolvedValue({ data: { id: 70, billing_service_id: "meter" } });
    query.maybeSingle.mockResolvedValue({ data: { id: 70 } });
  });

  it("does not create another instance when a durable hold conflicts or cannot be verified", async () => {
    mock.reserve.mockResolvedValueOnce({ok:false, reason:"duplicate"}).mockResolvedValueOnce({ok:false, reason:"unavailable"});
    expect((await create()).status).toBe(409);
    expect((await create()).status).toBe(503);
    expect(mock.post).not.toHaveBeenCalled();
    expect(mock.release).not.toHaveBeenCalled();
  });

  it("requests review instead of reissuing an uncertain provider create", async () => {
    mock.post.mockRejectedValueOnce({ code: "TIMEOUT" });
    expect((await create()).status).toBe(503);
    expect(mock.post).toHaveBeenCalledOnce();
    expect(mock.release).toHaveBeenCalledWith(expect.objectContaining({ userId: "customer" }), "review");
    expect(query.insert).not.toHaveBeenCalled();
  });

  it("checks cloud-init before the hold, encodes UTF-8 once and never persists the data", async () => {
    const user_data = "#cloud-config\n# Café\ntimezone: UTC\n";
    const response = await create({ user_data, backups_enabled: true, expected_hourly_usd: 0.01 });
    expect(response.status).toBe(200);
    expect(mock.get).toHaveBeenCalledWith("/images/linode/debian12");
    expect(mock.get.mock.invocationCallOrder[0]).toBeLessThan(mock.reserve.mock.invocationCallOrder[0]);
    expect(mock.post).toHaveBeenCalledWith("/linode/instances", expect.objectContaining({
      metadata: { user_data: Buffer.from(user_data).toString("base64") },
      backups_enabled: true, disk_encryption: "enabled",
    }));
    expect(JSON.stringify(query.insert.mock.calls)).not.toContain("Café");
    expect(await response.json()).toMatchObject({ pricing: { hourlyCost: 0.01, monthlyCost: 7.2 } });
    await mock.after.mock.calls[0][0]();
    expect(mock.settle).toHaveBeenCalledWith(expect.objectContaining({ requireMeter: true, serviceId: "meter" }));
    expect(mock.settle.mock.invocationCallOrder[0]).toBeLessThan(mock.email.mock.invocationCallOrder[0]);
    expect(mock.email).toHaveBeenCalledWith(expect.objectContaining({ event: "ready" }));
  });

  it("creates an independent VM from a current owned restore point without injecting credentials", async () => {
    selectSource();
    mock.get.mockResolvedValueOnce(source).mockResolvedValueOnce({ automatic: [point] })
      .mockResolvedValueOnce({ id: "g6-1", disk: 25600, memory: 1024, vcpus: 1 });
    const response = await create(restored);
    expect(response.status).toBe(200);
    expect(query.eq).toHaveBeenCalledWith("owner_id", "customer");
    expect(mock.get.mock.calls.map(call => call[0])).toEqual([
      "/linode/instances/1001", "/linode/instances/1001/backups", "/linode/types/g6-1",
    ]);
    expect(mock.get.mock.invocationCallOrder[2]).toBeLessThan(mock.reserve.mock.invocationCallOrder[0]);
    expect(mock.post.mock.calls[0][1]).toEqual({
      type: "g6-1", label: expect.any(String), region: "us-east", backups_enabled: false,
      backup_id: 14, disk_encryption: "enabled", tags: ["panel", "owner:customer"],
    });
    expect(await response.json()).toMatchObject({ ssh: null, os: "Restored backup" });
    await mock.after.mock.calls[0][0]();
    expect(mock.settle).toHaveBeenCalledWith(expect.objectContaining({ requireMeter: true, serviceId: "meter" }));
  });

  it("rejects mixed deployment methods before provider reads", async () => {
    for (const conflict of [{ image: "linode/debian12" }, { root_pass: "Test-Login92" }, { ssh_key_ids: [] }, { user_data: "#cloud-config" }]) {
      expect((await create({ ...restored, ...conflict })).status).toBe(400);
    }
    expect(mock.get).not.toHaveBeenCalled();
    expect(mock.reserve).not.toHaveBeenCalled();
  });

  it("requires both current owner mapping and the provider's matching owner tag", async () => {
    query.maybeSingle.mockResolvedValueOnce({ data: null });
    expect((await create(restored)).status).toBe(409);
    expect(mock.get).not.toHaveBeenCalled();
    selectSource();
    mock.get.mockResolvedValueOnce({ ...source, tags: ["panel", "owner:other"] });
    expect((await create(restored)).status).toBe(409);
    expect(mock.get).toHaveBeenCalledTimes(1);
    expect(mock.reserve).not.toHaveBeenCalled();
  });

  it("refuses missing, in-progress, unavailable or remote backups and undersized plans", async () => {
    for (const override of [{ id: 123 }, { status: "pending" }, { available: false }, { region: "us-west" }, { disks: [] }]) {
      selectSource();
      mock.get.mockResolvedValueOnce(source).mockResolvedValueOnce({ automatic: [{ ...point, ...override }] });
      expect((await create(restored)).status).toBe(409);
    }
    selectSource();
    mock.get.mockResolvedValueOnce(source).mockResolvedValueOnce({ snapshot: { current: { ...point, type: "snapshot" } } })
      .mockResolvedValueOnce({ id: "g6-1", disk: 22000, memory: 1024, vcpus: 1 });
    expect((await create(restored)).status).toBe(409);
    expect(mock.reserve).not.toHaveBeenCalled();
    expect(mock.post).not.toHaveBeenCalled();
  });

  it("refuses stale price, unavailable add-ons and oversized images before reserving", async () => {
    expect((await create({ expected_hourly_usd: 0.001 })).status).toBe(409);
    const options = catalog();
    mock.catalog.mockResolvedValue(options);
    options.regions[0].capabilities = [];
    expect((await create({ disk_encryption: true })).status).toBe(409);
    expect((await create({ backups_enabled: true })).status).toBe(409);
    expect((await create({ user_data: "#cloud-config" })).status).toBe(409);
    options.images[0].sizeMB = 30000;
    expect((await create()).status).toBe(400);
    expect(mock.reserve).not.toHaveBeenCalled();
    expect(mock.post).not.toHaveBeenCalled();
  });

  it("handles incompatible images and provider read failures without charges", async () => {
    mock.get.mockResolvedValueOnce({ is_public: true, capabilities: [] }).mockRejectedValueOnce(new Error("timeout"));
    expect((await create({ user_data: "#cloud-config" })).status).toBe(409);
    expect((await create({ user_data: "#cloud-config" })).status).toBe(503);
    expect(mock.reserve).not.toHaveBeenCalled();
  });

  it("does not announce readiness or retain a hold when v2 meter creation fails", async () => {
    mock.settle.mockRejectedValueOnce(new Error("meter unavailable"));
    await create();
    await mock.after.mock.calls[0][0]();
    expect(mock.destroy).toHaveBeenCalledWith(70);
    expect(mock.release).toHaveBeenCalledTimes(1);
    expect(mock.email).toHaveBeenCalledWith(expect.objectContaining({ event: "failed" }));
    expect(mock.email).not.toHaveBeenCalledWith(expect.objectContaining({ event: "ready" }));
    expect(mock.get).not.toHaveBeenCalled();
  });

  it("keeps a settled deployment traceable if final database status is uncertain", async () => {
    query.maybeSingle.mockResolvedValueOnce({ data: { id: 70 } })
      .mockResolvedValueOnce({ error: { message: "lost response" } })
      .mockResolvedValueOnce({ data: null, error: { message: "offline" } });
    await create();
    await mock.after.mock.calls[0][0]();
    expect(mock.settle).toHaveBeenCalledOnce();
    expect(mock.release).not.toHaveBeenCalled();
    expect(mock.destroy).not.toHaveBeenCalled();
    expect(mock.email).not.toHaveBeenCalledWith(expect.objectContaining({ event: "ready" }));
  });
});
