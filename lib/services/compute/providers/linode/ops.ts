// Linode day-2 operations: resize, metrics, console, reset-password,
// rebuild, backups. Each existing compute route branches here when
// servers.provider === 'linode'; response shapes match the Proxmox paths so
// the dashboard components keep working unchanged.

import { instanceHistory } from "./stats";
import { monitorSamples } from "./observability";
import type { SupabaseClient } from "@supabase/supabase-js";

import { LinodeClient } from "@/lib/services/linode/client";
import type {
    LinodeBackupsResponse,
    LinodeError,
    LinodeInstance,
    LinodeInstanceStats,
    LinodeLishResponse,
} from "@/lib/services/linode/types";
import {
    findLinodePlan,
    findLinodeRegion,
    getLinodeCatalog,
    isTypeAvailableInRegion,
    observedAvailability,
    planGeneration,
    resolveLinodePlanPrice,
    type LinodeCatalog,
} from "@/lib/pricing/linode-catalog";
import { getLinodeInstance, pollLinodeInstance } from "./lifecycle";
import { formatPlanLabel } from "@/lib/pricing/plan-display";

export const LINODE_PLAN_SLUG_PREFIX = "linode:";

export interface LinodeServerRow {
    id: number;
    created_at?: string;
    linode_id: number | null;
    location: string | null; // Linode region id
    plan_slug: string | null; // 'linode:<type_id>'
    memory_mb?: number | null;
    disk_gb?: number | null;
    status?: string | null;
    details?: Record<string, unknown> | null;
}

function requireLinodeId(server: LinodeServerRow): number {
    if (!server.linode_id) {
        throw new Error("Server is missing its Linode instance id");
    }
    return server.linode_id;
}

export function linodeTypeIdFromSlug(planSlug: string | null): string | null {
    if (!planSlug || !planSlug.startsWith(LINODE_PLAN_SLUG_PREFIX)) return null;
    return planSlug.slice(LINODE_PLAN_SLUG_PREFIX.length);
}

/** Whether backups are enabled per the row's details.linode block. */
function backupsEnabledFor(server: LinodeServerRow): boolean {
    const linode = server.details?.linode as { backups_enabled?: unknown } | undefined;
    return linode?.backups_enabled === true;
}

// ─── Resize ──────────────────────────────────────────────────────────────────

export interface LinodeResizeWirePlan {
    slug: string;
    name: string;
    generation: string | null;
    class: string;
    available: boolean | null;
    tier: "shared" | "dedicated";
    vcpu: number;
    memoryMB: number;
    diskGB: number;
    hourlyUSD: number;
    monthlyUSD: number;
    isCurrent: boolean;
    fits: boolean;
    reason?: string;
}

function tierForClass(cls: string): "shared" | "dedicated" {
    return cls === "nanode" || cls === "standard" ? "shared" : "dedicated";
}

/**
 * Resize targets — same wire shape as the Proxmox GET so the resize section
 * renders unchanged: every visible plan annotated with fits/reason, prices
 * region-resolved (what the customer would be billed after the resize).
 */
export async function getLinodeResizeOptions(
    server: LinodeServerRow,
    supabase: SupabaseClient
): Promise<{
    current: { planSlug: string | null; vcpu: number; memoryMB: number; diskGB: number; tier: string };
    plans: LinodeResizeWirePlan[];
}> {
    const catalog = await getLinodeCatalog(supabase);
    const region = server.location ?? "";
    const currentTypeId = linodeTypeIdFromSlug(server.plan_slug);
    const currentPlan = currentTypeId ? findLinodePlan(catalog, currentTypeId) : null;
    const currentDiskGB = Number(server.disk_gb || currentPlan?.diskGB || 0);

    // Same-size generations differ in stock, disk, transfer and price. Keep
    // each ID visible and evaluate availability independently of fit.
    const location = findLinodeRegion(catalog, region);
    const withBackups = backupsEnabledFor(server);
    const plans: LinodeResizeWirePlan[] = catalog.plans
        .map((p) => {
            const available = observedAvailability(catalog, p.id, region) ?? null;
            const price = resolveLinodePlanPrice(p, region);
            const rate = Number((price.hourlyUSD + (withBackups ? price.backupsHourlyUSD ?? 0 : 0)).toFixed(5));
            const isCurrent = p.id === currentTypeId;
            let fits = true;
            let reason: string | undefined;
            if (isCurrent) {
                fits = false;
                reason = "Current plan";
            } else if (!location || location.status !== "ok") {
                fits = false;
                reason = "This region is unavailable";
            } else if (available === false) {
                fits = false;
                reason = "Out of stock in this region";
            } else if (!(price.hourlyUSD > 0) || !Number.isFinite(rate)) {
                fits = false;
                reason = "Pricing is unavailable";
            } else if (withBackups && (!location.capabilities.includes("Backups") || !(Number(price.backupsHourlyUSD) > 0))) {
                fits = false;
                reason = "Backup pricing is unavailable for this plan";
            } else if (p.diskGB < currentDiskGB) {
                // Linode auto disk resize can't shrink below allocated disk.
                fits = false;
                reason = "Smaller disk than current plan";
            }
            return {
                slug: `${LINODE_PLAN_SLUG_PREFIX}${p.id}`,
                name: formatPlanLabel(p.label),
                class: p.class,
                generation: planGeneration(p.id),
                available,
                tier: tierForClass(p.class),
                vcpu: p.vcpus,
                memoryMB: p.memoryMB,
                diskGB: p.diskGB,
                hourlyUSD: rate,
                monthlyUSD: Number((rate * 720).toFixed(2)),
                isCurrent,
                fits,
                reason,
            };
        })
        .sort((a, b) => a.vcpu - b.vcpu || a.memoryMB - b.memoryMB || a.slug.localeCompare(b.slug));

    return {
        current: {
            planSlug: server.plan_slug ?? null,
            vcpu: Number(currentPlan?.vcpus ?? 0),
            memoryMB: Number(server.memory_mb ?? currentPlan?.memoryMB ?? 0),
            diskGB: currentDiskGB,
            tier: currentPlan ? tierForClass(currentPlan.class) : "shared",
        },
        plans,
    };
}

export interface LinodeResizeStart {
    targetTypeId: string;
    backupsHourly: number;
    /** Frozen customer rate after the resize (plan + backups add-on). */
    newHourlyRate: number;
    newMonthlyRate: number;
    plan: { label: string; vcpus: number; memoryMB: number; diskGB: number; class: string };
}

/** Validate a resize request and kick it off upstream (async migration). */
export async function startLinodeResize(
    server: LinodeServerRow,
    rawTarget: string,
    supabase: SupabaseClient
): Promise<LinodeResizeStart> {
    const linodeId = requireLinodeId(server);
    const targetTypeId = rawTarget.startsWith(LINODE_PLAN_SLUG_PREFIX)
        ? rawTarget.slice(LINODE_PLAN_SLUG_PREFIX.length)
        : rawTarget;

    const catalog = await getLinodeCatalog(supabase);
    const plan = findLinodePlan(catalog, targetTypeId);
    if (!plan) throw Object.assign(new Error(`Unknown plan: ${targetTypeId}`), { statusCode: 400 });

    const currentTypeId = linodeTypeIdFromSlug(server.plan_slug);
    if (currentTypeId === targetTypeId) {
        throw Object.assign(new Error("The server is already on this plan."), { statusCode: 400 });
    }
    const currentDiskGB = Number(server.disk_gb || (currentTypeId && findLinodePlan(catalog, currentTypeId)?.diskGB) || 0);
    if (plan.diskGB < currentDiskGB) {
        throw Object.assign(
            new Error("Cannot resize to a plan with a smaller disk."),
            { statusCode: 400 }
        );
    }
    const region = server.location ?? "";
    const location = findLinodeRegion(catalog, region);
    if (!location || location.status !== "ok") {
        throw Object.assign(new Error("This region is unavailable."), { statusCode: 409 });
    }
    if (!isTypeAvailableInRegion(catalog, targetTypeId, region)) {
        throw Object.assign(
            new Error("This plan is out of stock in this region."),
            { statusCode: 409 }
        );
    }

    const price = resolveLinodePlanPrice(plan, region);
    const backupsHourly = backupsEnabledFor(server) ? price.backupsHourlyUSD ?? 0 : 0;
    if (backupsEnabledFor(server) && (!location.capabilities.includes("Backups") || !(backupsHourly > 0))) {
        throw Object.assign(new Error("Backup pricing is unavailable for this plan."), { statusCode: 409 });
    }
    const newHourlyRate = Number((price.hourlyUSD + backupsHourly).toFixed(5));
    if (!(price.hourlyUSD > 0) || !Number.isFinite(newHourlyRate)) {
        throw Object.assign(new Error("Pricing is unavailable for this plan."), { statusCode: 409 });
    }

    await LinodeClient.post(`/linode/instances/${linodeId}/resize`, {
        type: targetTypeId,
        allow_auto_disk_resize: true,
    });

    return {
        targetTypeId,
        backupsHourly,
        newHourlyRate,
        newMonthlyRate: Number((newHourlyRate * 720).toFixed(2)),
        plan: {
            label: plan.label,
            vcpus: plan.vcpus,
            memoryMB: plan.memoryMB,
            diskGB: plan.diskGB,
            class: plan.class,
        },
    };
}

/** Wait for the requested plan and a settled power state in the same observation. */
export async function waitForLinodeResize(linodeId: number, targetTypeId: string) {
    return pollLinodeInstance(linodeId, {
        until: new Set(["running", "offline"]),
        expectedType: targetTypeId,
        timeoutMs: 20 * 60_000,
        fastIntervalMs: 10_000,
        fastWindowMs: 2 * 60_000,
        slowIntervalMs: 15_000,
    });
}

// ─── Metrics ─────────────────────────────────────────────────────────────────

interface VmMetricsWire {
    ok: true;
    metrics: {
        cpu: number;
        mem_used: number;
        mem_total: number;
        mem_pct: number;
        disk_read: number | null;
        disk_iops?: number | null;
        sample_status: "observed" | "waiting" | "unavailable";
        disk_write: number;
        net_in: number | null;
        net_out: number | null;
        uptime: number;
        status: string;
        timestamp: string;
    };
    history: Array<{
        time: number;
        cpu: number;
        mem_pct: number;
        net_in: number | null;
        net_out: number | null;
        disk_read: number | null;
        disk_iops?: number | null;
        disk_write: number;
    }>;
}

function linodeStatusToVmStatus(status: string): string {
    if (status === "offline" || status === "stopped") return "stopped";
    if (status === "running") return "running";
    return status;
}

/**
 * Adapt Linode's 24 h stats (5-minute granularity, bits/s network, no memory
 * metric) to the exact Proxmox-shaped response the monitoring tab renders.
 * Memory is not observable through the Linode API → reported as 0/unknown.
 */
export async function getLinodeMetricsResponse(
    server: LinodeServerRow
): Promise<VmMetricsWire> {
    const linodeId = requireLinodeId(server);

    // Redis-cache the upstream fetch: Linode stats move every ~5 min while the
    // dashboard polls every 15 s — no reason to hammer the API (or its 429s).
    const since = server.created_at ? Date.parse(server.created_at) : 0;
    const cacheKey = `linode:metrics:v3:${server.id}:${linodeId}:${since}`;
    try {
        const { redis } = await import("@/lib/redis");
        const cached = await redis.get(cacheKey);
        if (cached) return (typeof cached === "string" ? JSON.parse(cached) : cached) as VmMetricsWire;
    } catch {
        /* cache is best-effort */
    }

    const [instance, stats] = await Promise.all([
        getLinodeInstance(linodeId),
        LinodeClient.request<LinodeInstanceStats>("GET", `/linode/instances/${linodeId}/stats`, undefined,
            { retry: false, timeout: 4500 }).catch((e) => {
            // Stats are optional decoration — never fail the whole metrics
            // response over them. Linode 400s while an instance is fresh,
            // offline, or has collected no samples yet, and that particular
            // reason ("Stats are unavailable at this time.") trips the client's
            // capacity heuristic on the word "unavailable", so it arrives here
            // tagged CAPACITY rather than INVALID. Degrade on everything except
            // a dead token, which the instance fetch above surfaces anyway.
            const le = e as LinodeError;
            if (le.code === "AUTH") throw le;
            return null;
        }),
    ]);

    const memTotalBytes = Number(server.memory_mb || instance.specs?.memory || 0) * 1024 * 1024;
    if (instance.id !== linodeId || !Number.isFinite(since)) throw new Error("Cannot verify monitoring target.");
    const now = Date.now();
    const legacy = instanceHistory(stats?.data, instance.specs.vcpus)
        .filter(row => row.time * 1000 >= since && row.time * 1000 <= now);
    const fresh = (time?: number) => time != null && now - time * 1000 <= 15 * 60_000;
    const running = instance.status === "running";
    let history: VmMetricsWire["history"] = legacy;
    if (running && !fresh(legacy.at(-1)?.time)) {
        const current = await monitorSamples(linodeId, { now, since });
        // Never mix legacy block counts with operations per second in a series.
        history = fresh(current.at(-1)?.time)
            ? current.slice(-70).map(row => ({ ...row, mem_pct: 0, disk_read: null, disk_write: 0 }))
            : [];
    }
    const latest = history.at(-1);
    const response: VmMetricsWire = {
        ok: true,
        metrics: {
            cpu: latest?.cpu ?? 0,
            mem_used: 0,
            mem_total: memTotalBytes,
            mem_pct: 0,
            sample_status: latest ? "observed" : running && since > now - 15 * 60_000 ? "waiting" : "unavailable",
            disk_read: latest?.disk_read ?? null,
            ...(latest && "disk_iops" in latest && { disk_iops: latest.disk_iops }),
            disk_write: 0,
            net_in: latest?.net_in ?? null,
            net_out: latest?.net_out ?? null,
            uptime: 0,
            status: linodeStatusToVmStatus(instance.status),
            timestamp: new Date(latest ? latest.time * 1000 : Date.now()).toISOString(),
        },
        history,
    };

    try {
        const { redis } = await import("@/lib/redis");
        await redis.set(cacheKey, JSON.stringify(response), { ex: 60 });
    } catch {
        /* cache is best-effort */
    }

    return response;
}

// ─── Console (Lish) ──────────────────────────────────────────────────────────

export async function getLinodeConsole(server: LinodeServerRow): Promise<{
    kind: "lish";
    weblishUrl: string | null;
    glishUrl: string | null;
}> {
    const linodeId = requireLinodeId(server);
    const lish = await LinodeClient.post<LinodeLishResponse>(
        `/linode/instances/${linodeId}/lish`,
        {}
    );
    return {
        kind: "lish",
        weblishUrl: (lish.weblish_url as string | undefined) ?? null,
        glishUrl: (lish.glish_url as string | undefined) ?? null,
    };
}

// ─── Reset password (requires offline) ───────────────────────────────────────

/**
 * Orchestrated root-password reset: shutdown → wait offline → set password →
 * boot → wait running. Long-running (minutes) — call from after() with the
 * row's details.provisioning stages driving the realtime UI.
 */
export async function performLinodeResetPassword(
    server: LinodeServerRow,
    rootPass: string,
    onStage?: (stage: string, progress: number, message: string) => Promise<void> | void
): Promise<void> {
    const linodeId = requireLinodeId(server);

    const current = await getLinodeInstance(linodeId);
    if (current.status !== "offline") {
        await onStage?.("stopping", 20, "Shutting down for password reset...");
        await LinodeClient.post(`/linode/instances/${linodeId}/shutdown`, {});
        const down = await pollLinodeInstance(linodeId, {
            until: new Set(["offline"]),
            timeoutMs: 5 * 60_000,
        });
        if (!down.ok) throw new Error("Server did not shut down in time. Please try again.");
    }

    await onStage?.("resetting", 55, "Setting the new root password...");
    await LinodeClient.post(`/linode/instances/${linodeId}/password`, { root_pass: rootPass });

    await onStage?.("booting", 80, "Booting your server...");
    await LinodeClient.post(`/linode/instances/${linodeId}/boot`, {});
    const up = await pollLinodeInstance(linodeId, {
        until: new Set(["running"]),
        timeoutMs: 5 * 60_000,
    });
    if (!up.ok) throw new Error("Password was set but the server did not boot in time.");
}

// ─── Rebuild ─────────────────────────────────────────────────────────────────

export async function startLinodeRebuild(
    server: LinodeServerRow,
    opts: { imageId: string; rootPass: string; authorizedKeys?: string[] },
    catalog: LinodeCatalog
): Promise<{ imageLabel: string }> {
    const linodeId = requireLinodeId(server);
    const image = catalog.images.find((i) => i.id === opts.imageId);
    if (!image) {
        throw Object.assign(new Error(`Unknown image: ${opts.imageId}`), { statusCode: 400 });
    }
    await LinodeClient.post<LinodeInstance>(`/linode/instances/${linodeId}/rebuild`, {
        image: opts.imageId,
        root_pass: opts.rootPass,
        ...(opts.authorizedKeys && opts.authorizedKeys.length > 0
            ? { authorized_keys: opts.authorizedKeys }
            : {}),
    });
    return { imageLabel: image.label };
}

/**
 * A restore runs `running → restoring → offline` — Linode does NOT boot the
 * instance back up afterwards. The instance also keeps its pre-restore status
 * for a few seconds before flipping, so wait for it to *enter* `restoring`
 * first; polling straight for a terminal status would resolve instantly
 * against the stale one and report the restore finished before it began.
 * Without that transition we cannot prove this restore ran.
 */
export async function waitForLinodeRestore(linodeId: number) {
    const started = await pollLinodeInstance(linodeId, {
        until: new Set(["restoring"]),
        timeoutMs: 2 * 60_000,
        fastIntervalMs: 5_000,
        fastWindowMs: 60_000,
        slowIntervalMs: 10_000,
    });
    if (!started.ok) return started;
    return pollLinodeInstance(linodeId, {
        until: new Set(["offline", "running"]),
        timeoutMs: 30 * 60_000,
        fastIntervalMs: 10_000,
        fastWindowMs: 2 * 60_000,
        slowIntervalMs: 15_000,
    });
}

export async function waitForLinodeRebuild(linodeId: number) {
    return pollLinodeInstance(linodeId, {
        until: new Set(["running"]),
        timeoutMs: 15 * 60_000,
        fastIntervalMs: 5_000,
        fastWindowMs: 60_000,
        slowIntervalMs: 10_000,
    });
}

// ─── Rename ──────────────────────────────────────────────────────────────────

/** Push a rename upstream (best-effort — the DB row is the display truth). */
export async function renameLinodeInstance(server: LinodeServerRow, label: string): Promise<void> {
    const linodeId = requireLinodeId(server);
    await LinodeClient.put(`/linode/instances/${linodeId}`, { label });
}

// ─── Backups ─────────────────────────────────────────────────────────────────

export async function listLinodeBackups(server: LinodeServerRow): Promise<LinodeBackupsResponse> {
    const linodeId = requireLinodeId(server);
    const records = await LinodeClient.get<LinodeBackupsResponse>(`/linode/instances/${linodeId}/backups`);
    return {
        automatic: records.automatic ?? [],
        snapshot: {
            current: records.snapshot?.current ?? null,
            in_progress: records.snapshot?.in_progress ?? null,
        },
    };
}

/** Verify live membership before the destructive POST. The provider's backup
 * ID alone does not identify the server that owns it on a shared account. */
export async function verifyLinodeRestore(
    server: LinodeServerRow,
    backupId: number,
    ownerId: string,
): Promise<boolean> {
    const id = requireLinodeId(server);
    const vm = await getLinodeInstance(id);
    const owners = vm.tags?.filter(tag => tag.startsWith("owner:")) ?? [];
    const availability = vm.backups as { enabled: boolean; available?: boolean } | undefined;
    if (vm.id !== id || vm.region !== server.location || owners.length !== 1 ||
        owners[0] !== `owner:${ownerId}` || !vm.tags.includes("panel") ||
        !["running", "offline"].includes(vm.status) ||
        !availability?.enabled || availability.available !== true) return false;

    const list = await listLinodeBackups(server);
    if (list.snapshot.in_progress || list.automatic.some(b =>
        ["pending", "running", "needsPostProcessing"].includes(b.status))) return false;
    const current = [...list.automatic, list.snapshot.current].find(backup => backup?.id === backupId);
    if (!current) return false;
    const details = await LinodeClient.get<typeof current & { available: boolean; region: string }>(
        `/linode/instances/${id}/backups/${backupId}`
    );
    return !!details && details.id === backupId && details.region === vm.region &&
        details.created === current.created && details.status === "successful" && details.available === true &&
        !!details.finished && Number.isFinite(Date.parse(details.finished)) &&
        !!details.disks?.length && details.disks.every(d => Number.isSafeInteger(d.size) && d.size > 0) &&
        details.disks.reduce((sum, disk) => sum + disk.size, 0) <= vm.specs.disk;
}

export async function enableLinodeBackups(server: LinodeServerRow): Promise<void> {
    const linodeId = requireLinodeId(server);
    await LinodeClient.post(`/linode/instances/${linodeId}/backups/enable`, {});
}

export async function cancelLinodeBackups(server: LinodeServerRow): Promise<void> {
    const linodeId = requireLinodeId(server);
    await LinodeClient.post(`/linode/instances/${linodeId}/backups/cancel`, {});
}

export async function takeLinodeSnapshot(
    server: LinodeServerRow,
    label: string
): Promise<void> {
    const linodeId = requireLinodeId(server);
    await LinodeClient.post(`/linode/instances/${linodeId}/backups`, { label });
}

export async function restoreLinodeBackup(
    server: LinodeServerRow,
    backupId: number,
    overwrite: boolean
): Promise<void> {
    const linodeId = requireLinodeId(server);
    await LinodeClient.post(`/linode/instances/${linodeId}/backups/${backupId}/restore`, {
        linode_id: linodeId,
        overwrite,
    });
}
