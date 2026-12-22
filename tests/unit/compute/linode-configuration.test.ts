import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getLinodeOptionsResponse } from "@/lib/services/compute/providers/linode/options";

vi.mock("@/lib/admin/platform-settings", () => ({ getLinodeDeployEnabled: async () => true }));
vi.mock("@/lib/pricing/linode-catalog", async original => ({
    ...await original<typeof import("@/lib/pricing/linode-catalog")>(),
    getLinodeCatalog: async () => ({
        regions: [{ id: "us-east", status: "ok", capabilities: [] }],
        plans: [{
            id: "standard", label: "Shared", regionPrices: [], listHourlyUSD: 0.01,
            markupPct: 1, floorPerHourUSD: 0, backupsHourlyUSD: null,
        }],
        images: [{ id: "linode/debian12", deprecated: false }, { id: "old-image", deprecated: true }],
        regionsWithAvailabilityData: new Set(),
    }),
}));

describe("configuration reuse", () => {
    it("loads owner-scoped options and emits only supported catalog IDs", async () => {
        const query = {
            select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), in: vi.fn().mockReturnThis(),
            order: vi.fn().mockResolvedValue({ data: [
                { id: 1, name: "source", location: "us-east", plan_slug: "linode:standard", image: "linode/debian12",
                    details: { private: "do not include" }, linode_id: 99, ip: "192.0.2.1" },
                { id: 2, name: "legacy", location: "old-region", plan_slug: "linode:retired", image: "old-image" },
            ] }),
        };
        const keys = { select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), order: async () => ({ data: [] }) };
        const db = { from: (table: string) => table === "servers" ? query : keys } as unknown as SupabaseClient;
        const result = await getLinodeOptionsResponse(db, "user");
        expect(query.eq.mock.calls).toEqual([["owner_id", "user"], ["provider", "linode"]]);
        expect(query.in).toHaveBeenCalledWith("status", ["running", "stopped"]);
        expect(result.headers.get("Cache-Control")).toContain("no-store");
        expect((await result.json()).data.configurations).toEqual([
            { id: 1, name: "source", region: "us-east", type: "standard", image: "linode/debian12" },
            { id: 2, name: "legacy", region: null, type: null, image: null },
        ]);
    });
});
