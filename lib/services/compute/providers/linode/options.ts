// Linode deploy-options payload — the resell counterpart of the Proxmox
// options assembled inline in app/api/services/compute/options/route.ts.
// Consumed by the Linode deploy form (components/dashboard/compute/vps/linode.tsx).
//
// Prices on the wire are CUSTOMER prices (markup + floor already applied).
// Each plan carries its base resale price plus per-region overrides; the UI
// re-prices the plan table when the region changes.

import { NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";

import {
    getLinodeCatalog,
    capacityByRegion,
    planGeneration,
    resolveLinodePlanPrice,
    type LinodeCatalogPlan,
} from "@/lib/pricing/linode-catalog";
import { getLinodeDeployEnabled } from "@/lib/admin/platform-settings";
import { formatPlanLabel } from "@/lib/pricing/plan-display";

interface PlanPriceWire {
    hourlyUSD: number;
    monthlyUSD: number;
    backupsHourlyUSD: number | null;
    backupsMonthlyUSD: number | null;
}

export interface LinodePlanWire {
    id: string;
    generation?: string | null;
    label: string;
    class: string;
    vcpus: number;
    memoryMB: number;
    diskGB: number;
    transferGB: number;
    networkOutMbps: number;
    price: PlanPriceWire;
    /** Region-specific customer prices (Linode region_prices × markup). */
    regionOverrides: Record<string, PlanPriceWire>;
}

export interface LinodeComputeOptions {
    provider: "linode";
    deployEnabled: boolean;
    regions: Array<{
        id: string;
        label: string;
        country: string;
        diskEncryption: boolean;
        backups: boolean;
        metadata: boolean;
        available: boolean;
        availabilityCheckedAt?: string | null;
    }>;
    images: Array<{
        id: string;
        label: string;
        vendor: string | null;
        deprecated: boolean;
        sizeMB: number;
    }>;
    plans: LinodePlanWire[];
    /** regionId → exact typeId → true/false. Omitted pairs have no confirmed observation. */
    availability: Record<string, Record<string, boolean>>;
    sshKeys: Array<{ id: string; label: string; fingerprint: string }>;
    sshKeysUnavailable: boolean;
    configurations?: Array<{
        id: number;
        name: string;
        region: string | null;
        type: string | null;
        image: string | null;
    }>;
    configurationsUnavailable?: boolean;
}

function priceWire(plan: LinodeCatalogPlan, regionId: string): PlanPriceWire {
    const p = resolveLinodePlanPrice(plan, regionId);
    return {
        hourlyUSD: p.hourlyUSD,
        monthlyUSD: p.monthlyUSD,
        backupsHourlyUSD: p.backupsHourlyUSD,
        backupsMonthlyUSD: p.backupsMonthlyUSD,
    };
}

export async function getLinodeOptionsResponse(
    supabase: SupabaseClient,
    userId: string
): Promise<NextResponse> {
    const [catalog, deployEnabled, sshKeysRes, servers] = await Promise.all([
        getLinodeCatalog(supabase),
        getLinodeDeployEnabled(),
        supabase
            .from("user_ssh_keys")
            .select("id, label, fingerprint_sha256")
            .eq("user_id", userId)
            .order("created_at", { ascending: false }),
        // Only catalog choices are reusable. Never return full VM details,
        // provider IDs, user data, IP assignments or existing credentials.
        supabase.from("servers")
            .select("id,name,location,plan_slug,image:details->linode->>image")
            .eq("owner_id", userId)
            .eq("provider", "linode")
            .in("status", ["running", "stopped"])
            .order("name"),
    ]);

    const plans: LinodePlanWire[] = catalog.plans.map((plan) => {
        const regionOverrides: Record<string, PlanPriceWire> = {};
        for (const id of new Set([...plan.regionPrices, ...(plan.backupsRegionPrices ?? [])].map(rp => rp.id))) {
            if (catalog.regions.some(r => r.id === id)) regionOverrides[id] = priceWire(plan, id);
        }
        return {
            id: plan.id,
            generation: planGeneration(plan.id),
            label: formatPlanLabel(plan.label),
            class: plan.class,
            vcpus: plan.vcpus,
            memoryMB: plan.memoryMB,
            diskGB: plan.diskGB,
            transferGB: plan.transferGB,
            networkOutMbps: plan.networkOutMbps,
            price: priceWire(plan, ""),
            regionOverrides,
        };
    });

    const options: LinodeComputeOptions = {
        provider: "linode",
        deployEnabled,
        regions: catalog.regions.map((r) => ({
            id: r.id,
            label: r.label,
            country: r.country,
            diskEncryption: r.capabilities.includes("Disk Encryption"),
            backups: r.capabilities.includes("Backups"),
            metadata: r.capabilities.includes("Metadata"),
            available: r.status === "ok",
            availabilityCheckedAt: r.availabilityCheckedAt ?? null,
        })),
        images: catalog.images.map((i) => ({
            id: i.id,
            label: i.label,
            vendor: i.vendor,
            deprecated: i.deprecated,
            sizeMB: i.sizeMB,
        })),
        plans,
        availability: capacityByRegion(catalog),
        configurationsUnavailable: !!servers.error,
        configurations: (servers.data ?? []).map(server => {
            const typeId = String(server.plan_slug ?? "").replace(/^linode:/, "");
            return {
                id: Number(server.id),
                name: String(server.name),
                region: catalog.regions.find(r => r.id === server.location && r.status === "ok")?.id ?? null,
                type: plans.find(p => p.id === typeId)?.id ?? null,
                image: catalog.images.find(i => i.id === server.image && !i.deprecated)?.id ?? null,
            };
        }),
        sshKeysUnavailable: !!sshKeysRes.error,
        sshKeys: (sshKeysRes.data ?? []).map((k) => ({
            id: String(k.id),
            label: String(k.label),
            fingerprint: String(k.fingerprint_sha256),
        })),
    };

    return NextResponse.json({ ok: true, data: options }, { headers: { "Cache-Control": "private, no-store" } });
}
