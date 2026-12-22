import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock('@/lib/services/compute/mutation-lock', async (original) => ({
  ...await original<typeof import('@/lib/services/compute/mutation-lock')>(),
  acquireVmMutation: async () => ({ token: 'test', release: async () => {} }),
}));
import type { SupabaseClient } from "@supabase/supabase-js";
import { runLinodeBackupsAction } from "@/lib/services/compute/providers/linode/flows";

const m = vi.hoisted(() => ({
    get: vi.fn(), post: vi.fn(), after: vi.fn(), rerate: vi.fn(), notify: vi.fn(), catalog: vi.fn(),
}));
vi.mock("next/server", () => ({ after: m.after }));
vi.mock("@/lib/supabase/server", () => ({ createWorkerClient: vi.fn() }));
vi.mock("@/lib/services/linode/client", () => ({ LinodeClient: { get: m.get, post: m.post } }));
vi.mock("@/lib/services/compute/providers/linode/create", () => ({ validateRootPassword: vi.fn() }));
vi.mock("@/lib/billing/credits", () => ({
    BillingCredits: { rerateActiveCompute: m.rerate, hasSufficientBalance: vi.fn().mockResolvedValue(true) },
}));
vi.mock("@/lib/services/shared/service-event-email", () => ({ sendServiceEventEmail: vi.fn() }));
vi.mock("@/lib/audit", () => ({ AuditLogService: { create: vi.fn().mockResolvedValue(undefined) } }));
vi.mock("@/lib/notifications/service", () => ({
    NotificationService: { create: m.notify }, createServiceNotification: vi.fn(),
}));
vi.mock("@/lib/pricing/linode-catalog", async original => ({
    ...await original<typeof import("@/lib/pricing/linode-catalog")>(), getLinodeCatalog: m.catalog,
}));

const query = { select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), update: vi.fn().mockReturnThis(), maybeSingle: vi.fn() };
const server = { id: 1, name: "web", plan_slug: "linode:p1", location: "us-east", linode_id: 123, billing_service_id: "meter",
    status: "running", hourly_cost: 0.035, details: { linode: { backups_enabled: true, backups_hourly_usd: 0.005 } } };
const vm = { id: 123, region: "us-east", tags: ["panel", "owner:user"], backups: { enabled: true, available: true },
    status: "running", specs: { disk: 25000 } };
const point = { id: 40, available: true, region: "us-east", status: "successful", created: "2026-01-01T00:00:00",
    finished: "2026-01-01T00:05:00", disks: [{ size: 9000 }] };
const list = { automatic: [point], snapshot: { current: null, in_progress: null } };
function run(action: "restore" | "enable" | "cancel" = "restore") {
    return runLinodeBackupsAction({
        action, server, user: { id: "user" }, backupId: 40, overwrite: true,
        supabase: { from: () => query } as unknown as SupabaseClient,
    });
}
beforeEach(() => {
    vi.clearAllMocks();
    m.get.mockReset();
    m.post.mockResolvedValue({});
    m.rerate.mockResolvedValue(undefined);
    m.notify.mockResolvedValue(undefined);
    query.maybeSingle.mockResolvedValue({ data: server });
    m.catalog.mockResolvedValue({
        regions: [{ id: "us-east", capabilities: ["Backups"] }],
        plans: [{ id: "p1", listHourlyUSD: 0.9, markupPct: 1, floorPerHourUSD: 0, regionPrices: [], backupsHourlyUSD: 0.008 }],
    });
});

describe("backup lifecycle", () => {
    it("requires a fresh, complete, available restore point on the specific server", async () => {
        m.get.mockResolvedValueOnce(vm).mockResolvedValueOnce(list).mockResolvedValueOnce(point);
        expect(await run()).toMatchObject({ ok: true, status: 202 });
        expect(m.get.mock.calls.map(call => call[0])).toEqual([
            "/linode/instances/123", "/linode/instances/123/backups", "/linode/instances/123/backups/40",
        ]);
        expect(m.post).toHaveBeenCalledWith("/linode/instances/123/backups/40/restore", { linode_id: 123, overwrite: true });
        expect(m.after).toHaveBeenCalledOnce();
        expect(m.notify).not.toHaveBeenCalled();
    });
    it("refuses unavailable, foreign or incomplete restore points before mutation", async () => {
        for (const change of [{ id: 42 }, { status: "running" }, { available: false }, { region: "us-west" }, { finished: null }, { disks: [] }]) {
            m.get.mockResolvedValueOnce(vm).mockResolvedValueOnce(list).mockResolvedValueOnce({ ...point, ...change });
            expect(await run()).toMatchObject({ ok: false, status: 409 });
        }
        expect(m.post).not.toHaveBeenCalled();
        expect(query.update).not.toHaveBeenCalled();
    });
    it("refuses an ownership mismatch and rejects a pending backup", async () => {
        query.maybeSingle.mockResolvedValueOnce({ data: null });
        expect(await run()).toMatchObject({ ok: false });
        expect(m.get).not.toHaveBeenCalled();
        m.get.mockResolvedValueOnce({ ...vm, tags: ["panel", "owner:other"] });
        expect(await run()).toMatchObject({ ok: false });
        m.get.mockResolvedValueOnce(vm).mockResolvedValueOnce({ ...list, snapshot: { in_progress: { id: 55 } } });
        expect(await run()).toMatchObject({ ok: false });
        expect(m.post).not.toHaveBeenCalled();
    });
    it("applies add-on changes without re-pricing the base VM", async () => {
        expect(await run("cancel")).toMatchObject({ ok: true, data: { hourlyUSD: 0.03 } });
        expect(m.catalog).not.toHaveBeenCalled();
        query.maybeSingle.mockResolvedValueOnce({ data: { ...server, hourly_cost: 0.03, details: { linode: { backups_enabled: false } } } });
        expect(await run("enable")).toMatchObject({ ok: true, data: { hourlyUSD: 0.038 } });
        expect(query.update).toHaveBeenCalledWith(expect.objectContaining({
            details: { linode: { backups_enabled: true, backups_hourly_usd: 0.008, backups_plan_type: "p1" } },
        }));
    });
    it("does not guess a price when either the quote or original add-on is missing", async () => {
        query.maybeSingle.mockResolvedValueOnce({ data: { ...server, details: { linode: { backups_enabled: true } } } });
        expect(await run("cancel")).toMatchObject({ ok: false });
        query.maybeSingle.mockResolvedValueOnce({ data: { ...server, details: { linode: { backups_enabled: false } } } });
        m.catalog.mockResolvedValueOnce({ plans: [], regions: [] });
        expect(await run("enable")).toMatchObject({ ok: false });
        expect(m.post).not.toHaveBeenCalled();
    });
});
