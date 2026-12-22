// Shared Linode day-2 orchestration flows — resize, rebuild, and backup
// actions including their billing re-rates. Extracted from the dashboard
// routes (app/api/services/compute/vms/[id]/…) so the public v1 API
// (app/api/v1/compute/…) reuses the exact same semantics. Both route families
// stay thin wrappers that differ only in auth + response envelope.
//
// Flow functions never build HTTP responses: failures come back as
// { ok: false, status, message } so each caller renders its own envelope.

import { guardVmFlow, type VmBackground } from "@/lib/services/compute/with-vm-lease";
import type { SupabaseClient } from "@supabase/supabase-js";

import { createWorkerClient } from "@/lib/supabase/server";
import { HOURS_IN_MONTH } from "@/lib/pricing/hours";
import { BillingCredits } from "@/lib/billing/credits";
import {
    findLinodePlan,
    getLinodeCatalog,
    resolveLinodePlanPrice,
} from "@/lib/pricing/linode-catalog";
import type { LinodeBackupsResponse, LinodeError } from "@/lib/services/linode/types";
import { sendServiceEventEmail } from "@/lib/services/shared/service-event-email";
import { NotificationService, createServiceNotification } from "@/lib/notifications/service";
import { AuditLogService } from "@/lib/audit";
import { validateRootPassword } from "./create";
import { sanitizeProviderMessage } from "./errors";
import {
    cancelLinodeBackups,
    enableLinodeBackups,
    getLinodeResizeOptions,
    linodeTypeIdFromSlug,
    listLinodeBackups,
    restoreLinodeBackup,
    verifyLinodeRestore,
    startLinodeRebuild,
    startLinodeResize,
    takeLinodeSnapshot,
    waitForLinodeRebuild,
    waitForLinodeResize,
    waitForLinodeRestore,
} from "./ops";

/** Non-HTTP failure shape — callers translate into their own envelope. */
export type LinodeFlowFailure = { ok: false; status: number; message: string };

/** Map an upstream LinodeError into a flow failure (same as the old routes). */
export function mapLinodeFlowError(e: unknown, fallback: string): LinodeFlowFailure {
    const le = e as LinodeError;
    if (le?.code === "INVALID" && le.message) {
        return { ok: false, status: 400, message: sanitizeProviderMessage(le.message, fallback) };
    }
    console.error("[Linode Flow]", fallback, le?.message ?? e);
    return { ok: false, status: 502, message: fallback };
}

/** Resolve a user's SSH public keys by id (owner-scoped, all-or-nothing). */
export async function resolveUserSshKeys(
    supabase: SupabaseClient,
    userId: string,
    sshKeyIds: string[]
): Promise<{ ok: true; keys: string[] } | LinodeFlowFailure> {
    if (sshKeyIds.length === 0) return { ok: true, keys: [] };
    const { data: keys, error: keysError } = await supabase
        .from("user_ssh_keys")
        .select("id, public_key")
        .eq("user_id", userId)
        .in("id", sshKeyIds);
    if (keysError || (keys?.length ?? 0) !== sshKeyIds.length) {
        return { ok: false, status: 400, message: "One or more selected SSH keys no longer exist." };
    }
    return { ok: true, keys: (keys ?? []).map((k) => String(k.public_key).trim()) };
}

// ─── Resize ──────────────────────────────────────────────────────────────────

export interface LinodeResizeFlowServer {
    id: number;
    status: string | null;
    linode_id: number | null;
    location: string | null;
    plan_slug: string | null;
    memory_mb: number | null;
    disk_gb: number | null;
    details: Record<string, unknown> | null;
    billing_service_id: string | null;
}

/**
 * Linode resize: validate against the synced catalog, kick off the upstream
 * migration, then (in the background) wait for it to settle, update the stored
 * specs, and re-rate the billing meter to the new frozen customer price.
 *
 * Linode powers the instance off, migrates, and boots it back if it was
 * running — so both running and stopped servers may start a resize.
 */
export const startLinodeResizeFlow = guardVmFlow("resize", resizeInstance);
async function resizeInstance({
    supabase,
    server,
    userId,
    planSlug,
}: {
    supabase: SupabaseClient;
    server: LinodeResizeFlowServer;
    userId: string;
    planSlug: string;
}, after: VmBackground): Promise<{ ok: true } | LinodeFlowFailure> {
    const serverId = server.id;
    const status = String(server.status);
    if (status !== "running" && status !== "stopped") {
        return { ok: false, status: 409, message: "Server must be running or stopped to resize." };
    }
    if (!server.linode_id) {
        return { ok: false, status: 422, message: "Server configuration is incomplete." };
    }

    const row = {
        id: serverId,
        linode_id: server.linode_id,
        location: server.location,
        plan_slug: server.plan_slug,
        memory_mb: server.memory_mb,
        disk_gb: server.disk_gb,
        details: server.details,
    };

    let resize;
    try {
        // Funds gate happens before the upstream call: probe the target rate first.
        const preview = await getLinodeResizeOptions(row, supabase);
        const target = preview.plans.find(
            (p) => p.slug === planSlug || p.slug === `linode:${planSlug}`
        );
        if (!target) {
            return { ok: false, status: 400, message: "That plan is no longer available." };
        }
        if (!target.fits) {
            return {
                ok: false,
                status: 409,
                message: target.reason ?? "This plan is unavailable for your server.",
            };
        }
        const hasFunds = await BillingCredits.hasSufficientBalance(userId, target.hourlyUSD);
        if (!hasFunds) {
            return {
                ok: false,
                status: 402,
                message: `Insufficient balance. You need at least $${target.hourlyUSD.toFixed(2)} to resize.`,
            };
        }

        resize = await startLinodeResize(row, planSlug, supabase);
    } catch (e) {
        const err = e as Error & { statusCode?: number; code?: string; message: string };
        const statusCode = err.statusCode ?? (err.code === "CAPACITY" ? 409 : 502);
        const message =
            err.statusCode || err.code === "CAPACITY" || err.code === "INVALID"
                ? err.message
                : "Unable to start the resize. Please try again.";
        console.error("[VM Resize] Linode start failed:", err.message);
        return { ok: false, status: statusCode, message };
    }

    const priorStatus = status;
    const startedAt = new Date().toISOString();
    const linodeDetails = (row.details?.linode as Record<string, unknown> | undefined) ?? {};
    const billingServiceId = server.billing_service_id ?? null;
    const linodeId = server.linode_id;

    await supabase
        .from("servers")
        .update({
            status: "provisioning",
            details: {
                linode: linodeDetails,
                provisioning: {
                    stage: "resizing",
                    progress: 10,
                    message: `Resizing to ${resize.plan.label}…`,
                    started_at: startedAt,
                    resize: {
                        type: resize.targetTypeId, hourly: resize.newHourlyRate,
                        monthly: resize.newMonthlyRate, backupsHourly: resize.backupsHourly, plan: resize.plan,
                    },
                },
            },
        })
        .eq("id", serverId);

    after(async () => {
        const svc = await createWorkerClient();
        let failureMessage = "We couldn't confirm the resize. Contact support to verify your current plan.";
        try {
            const poll = await waitForLinodeResize(linodeId, resize.targetTypeId);
            if (!poll.ok || !poll.instance) {
                throw new Error(poll.timedOut ? "Resize timed out upstream." : "Resize failed upstream.");
            }

            const finalStatus = poll.instance.status === "offline" ? "stopped" : "running";
            failureMessage = "The resize completed, but we couldn't confirm the plan update in your account. Contact support.";
            const { data: updated, error: updateError } = await svc
                .from("servers")
                .update({
                    status: finalStatus,
                    cpu_cores: resize.plan.vcpus,
                    memory_mb: resize.plan.memoryMB,
                    disk_gb: resize.plan.diskGB,
                    plan_slug: `linode:${resize.targetTypeId}`,
                    hourly_cost: resize.newHourlyRate,
                    monthly_cost: resize.newMonthlyRate,
                    tier:
                        resize.plan.class === "nanode" || resize.plan.class === "standard"
                            ? "shared"
                            : "dedicated",
                    details: {
                        linode: {
                            ...linodeDetails, type: resize.targetTypeId, class: resize.plan.class,
                            backups_hourly_usd: resize.backupsHourly || null,
                            backups_plan_type: resize.backupsHourly ? resize.targetTypeId : null,
                        },
                        provisioning: {
                            stage: "complete",
                            progress: 100,
                            message: `Resized to ${resize.plan.label}`,
                            started_at: startedAt,
                            completed_at: new Date().toISOString(),
                        },
                    },
                })
                .eq("id", serverId)
                .select("id")
                .single();
            if (updateError || !updated) {
                throw new Error(updateError?.message ?? "Resize update did not return a server row.");
            }

            if (billingServiceId) {
                await BillingCredits.rerateActiveCompute({
                    serviceId: billingServiceId,
                    hourlyRate: resize.newHourlyRate,
                }).catch((e) => console.error("[VM Resize] re-rate failed:", e));
            }
        } catch (err) {
            console.error("[VM Resize] Linode resize failed:", err instanceof Error ? err.message : err);
            try {
                await svc
                    .from("servers")
                    .update({
                        status: priorStatus,
                        details: {
                            linode: linodeDetails,
                            provisioning: {
                                stage: "failed",
                                progress: 100,
                                message: failureMessage,
                                failed_at: new Date().toISOString(),
                            },
                        },
                    })
                    .eq("id", serverId)
                    .eq("status", "provisioning");
            } catch {
                /* best-effort failure reporting */
            }
        }
    });

    return { ok: true };
}

// ─── Rebuild ─────────────────────────────────────────────────────────────────

export interface LinodeRebuildFlowServer {
    id: number;
    name: string | null;
    status: string | null;
    provider: string | null;
    linode_id: number | null;
    location: string | null;
    details: Record<string, unknown> | null;
}

/**
 * Rebuild a Linode-backed server with a fresh image: wipes all disks, deploys
 * the chosen image with a new root password (+ optional SSH keys), and boots.
 * Linode-only — Proxmox servers use custom-image reprovisioning instead.
 */
export const startLinodeRebuildFlow = guardVmFlow("rebuild", rebuildInstance);
async function rebuildInstance({
    supabase,
    server,
    user,
    imageId,
    rootPass,
    sshKeyIds,
    userAgent,
}: {
    supabase: SupabaseClient;
    server: LinodeRebuildFlowServer;
    user: { id: string; email?: string | null };
    imageId: string;
    rootPass: string;
    sshKeyIds: string[];
    userAgent?: string | null;
}, after: VmBackground): Promise<{ ok: true } | LinodeFlowFailure> {
    const serverId = server.id;

    if (!imageId) return { ok: false, status: 400, message: "image is required" };
    const passError = validateRootPassword(rootPass);
    if (passError) return { ok: false, status: 400, message: passError };

    if (server.provider !== "linode") {
        return { ok: false, status: 400, message: "Rebuild is not available for this server." };
    }
    if (!server.linode_id) {
        return { ok: false, status: 422, message: "Server is still provisioning" };
    }
    const status = String(server.status);
    if (status !== "running" && status !== "stopped") {
        return { ok: false, status: 409, message: "Server must be running or stopped to rebuild." };
    }

    // Resolve SSH keys (owner-scoped).
    const resolved = await resolveUserSshKeys(supabase, user.id, sshKeyIds.slice(0, 25));
    if (!resolved.ok) return resolved;
    const authorizedKeys = resolved.keys;

    const row = {
        id: serverId,
        linode_id: server.linode_id,
        location: server.location,
        plan_slug: null,
    };
    const linodeDetails = (server.details?.linode as Record<string, unknown> | undefined) ?? {};
    const startedAt = new Date().toISOString();
    const linodeId = server.linode_id;

    let imageLabel: string;
    try {
        const catalog = await getLinodeCatalog(supabase);
        const started = await startLinodeRebuild(row, { imageId, rootPass, authorizedKeys }, catalog);
        imageLabel = started.imageLabel;
    } catch (e) {
        const err = e as Error & { statusCode?: number; code?: string };
        const statusCode = err.statusCode ?? 502;
        const message =
            err.statusCode || err.code === "INVALID"
                ? err.message
                : "Unable to start the rebuild. Please try again.";
        console.error("[VM Rebuild] start failed:", err.message);
        return { ok: false, status: statusCode, message };
    }

    await supabase
        .from("servers")
        .update({
            status: "provisioning",
            details: {
                linode: { ...linodeDetails, image: imageId, image_label: imageLabel },
                provisioning: {
                    stage: "rebuilding",
                    progress: 15,
                    message: `Rebuilding with ${imageLabel}…`,
                    started_at: startedAt,
                },
            },
        })
        .eq("id", serverId);

    // Audit destructive user op (best-effort).
    AuditLogService.create({
        user_id: user.id,
        user_email: user.email ?? undefined,
        user_role: "user",
        action: "update",
        service_type: "compute",
        service_id: String(serverId),
        service_name: String(server.name ?? ""),
        metadata: { operation: "rebuild", image: imageId },
        user_agent: userAgent || undefined,
    }).catch(() => {});

    after(async () => {
        const svc = await createWorkerClient();
        try {
            const poll = await waitForLinodeRebuild(linodeId);
            if (!poll.ok) {
                throw new Error(poll.timedOut ? "Rebuild timed out upstream." : "Rebuild failed upstream.");
            }
            await svc
                .from("servers")
                .update({
                    status: "running",
                    os: imageLabel,
                    details: {
                        linode: { ...linodeDetails, image: imageId, image_label: imageLabel },
                        provisioning: {
                            stage: "complete",
                            progress: 100,
                            message: "Rebuild complete",
                            started_at: startedAt,
                            completed_at: new Date().toISOString(),
                        },
                    },
                })
                .eq("id", serverId);

            await sendServiceEventEmail({
                userEmail: user.email,
                serviceType: "Virtual Server",
                serviceName: String(server.name ?? `Server #${serverId}`),
                event: "updated",
                summary: `Your server was rebuilt with ${imageLabel}.`,
                actionPath: `/dashboard/services/compute/vps/${serverId}`,
            });
            try {
                await NotificationService.create(
                    createServiceNotification({
                        userId: user.id,
                        serviceType: "compute",
                        action: "updated",
                        serviceName: String(server.name ?? `Server #${serverId}`),
                        serviceId: String(serverId),
                        metadata: { operation: "rebuild", image: imageLabel },
                    })
                );
            } catch {}
        } catch (err) {
            const failureMessage = err instanceof Error ? err.message : String(err);
            console.error("[VM Rebuild] failed:", failureMessage);
            try {
                await svc
                    .from("servers")
                    .update({
                        status: "failed",
                        details: {
                            linode: linodeDetails,
                            provisioning: {
                                stage: "failed",
                                progress: 0,
                                message: failureMessage,
                                started_at: startedAt,
                                failed_at: new Date().toISOString(),
                            },
                        },
                    })
                    .eq("id", serverId);
            } catch {}
            await sendServiceEventEmail({
                userEmail: user.email,
                serviceType: "Virtual Server",
                serviceName: String(server.name ?? `Server #${serverId}`),
                event: "failed",
                errorMessage: failureMessage,
                actionPath: `/dashboard/services/compute/vps/${serverId}`,
            });
        }
    });

    return { ok: true };
}

// ─── Backups ─────────────────────────────────────────────────────────────────

export interface LinodeBackupsFlowServer {
    id: number;
    name: string | null;
    linode_id: number | null;
    location: string | null;
    plan_slug: string | null;
    details: Record<string, unknown> | null;
    billing_service_id: string | null;
}

async function backupHourlyRate(
    db: SupabaseClient,
    server: LinodeBackupsFlowServer,
): Promise<number | null> {
    const details = (server.details?.linode ?? {}) as Record<string, unknown>;
    const type = linodeTypeIdFromSlug(server.plan_slug);
    if (!type) return null;
    if (details.backups_enabled === true) {
        // An enabled add-on is a frozen price component. Reconstructing it
        // from today's plan would change the amount paid for the VM itself.
        if (details.backups_plan_type && details.backups_plan_type !== type) return null;
        const stored = Number(details.backups_hourly_usd);
        return Number.isFinite(stored) && stored > 0 ? stored : null;
    }
    const catalog = await getLinodeCatalog(db);
    const plan = findLinodePlan(catalog, type);
    const region = catalog.regions.find(r => r.id === server.location);
    if (!plan || !region?.capabilities.includes("Backups")) return null;
    const rate = resolveLinodePlanPrice(plan, region.id).backupsHourlyUSD;
    return rate !== null && Number.isFinite(rate) && rate > 0 ? rate : null;
}

export interface LinodeBackupsOverview {
    enabled: boolean;
    backups: LinodeBackupsResponse;
    pricing: { hourlyUSD: number | null; monthlyUSD: number | null };
}

/**
 * Backups tab payload: current state, backup list (when enabled), and the
 * add-on price quote so an enable card/client can show what it costs.
 * Throws LinodeError — map with mapLinodeFlowError.
 */
export async function getLinodeBackupsOverview(
    supabase: SupabaseClient,
    server: LinodeBackupsFlowServer
): Promise<LinodeBackupsOverview> {
    const linode = (server.details?.linode ?? {}) as { backups_enabled?: unknown };
    const enabled = linode.backups_enabled === true;

    const backups = enabled
        ? await listLinodeBackups({
              id: server.id,
              linode_id: server.linode_id,
              location: server.location,
              plan_slug: server.plan_slug,
          })
        : { automatic: [], snapshot: { current: null, in_progress: null } };

    const rate = await backupHourlyRate(supabase, server);
    return {
        enabled,
        backups,
        pricing: {
            hourlyUSD: rate,
            monthlyUSD: rate === null ? null : Number((rate * HOURS_IN_MONTH).toFixed(2)),
        },
    };
}

export type LinodeBackupsActionResult =
    | { ok: true; status: number; data: Record<string, unknown> }
    | LinodeFlowFailure;

/**
 * Execute a backups action (enable | cancel | snapshot | restore).
 *
 * Only the add-on changes. The customer's stored base rate stays frozen.
 */
export const runLinodeBackupsAction = guardVmFlow("backups", changeBackups);
async function changeBackups({
    supabase,
    server,
    user,
    action,
    label,
    backupId: rawBackupId,
    overwrite,
    userAgent,
}: {
    supabase: SupabaseClient;
    server: LinodeBackupsFlowServer;
    user: { id: string; email?: string | null };
    action: "enable" | "cancel" | "snapshot" | "restore";
    label?: string;
    backupId?: number;
    overwrite?: boolean;
    userAgent?: string | null;
}, after: VmBackground): Promise<LinodeBackupsActionResult> {
    const serverId = server.id;
    const row = {
        id: server.id,
        linode_id: server.linode_id,
        location: server.location,
        plan_slug: server.plan_slug,
    };
    const { data: current, error: lookupError } = await supabase.from("servers")
        .select("status, hourly_cost, plan_slug, location, billing_service_id, details")
        .eq("id", serverId).eq("owner_id", user.id).eq("provider", "linode")
        .eq("linode_id", server.linode_id).maybeSingle();
    if (lookupError) return { ok: false, status: 503, message: "Could not verify server details." };
    if (!current || !server.linode_id || !["running", "stopped"].includes(current.status) ||
        current.plan_slug !== server.plan_slug || current.location !== server.location) {
        return { ok: false, status: 409, message: "The server is unavailable or has changed. Refresh before trying again." };
    }
    const linodeDetails = (current.details?.linode ?? {}) as Record<string, unknown>;

    const audit = (operation: string, metadata?: Record<string, unknown>) =>
        AuditLogService.create({
            user_id: user.id,
            user_email: user.email ?? undefined,
            user_role: "user",
            action: "update",
            service_type: "compute",
            service_id: String(serverId),
            service_name: String(server.name ?? ""),
            metadata: { operation, ...(metadata ?? {}) },
            user_agent: userAgent || undefined,
        }).catch(() => {});

    try {
        if (action === "enable" || action === "cancel") {
            const enabling = action === "enable";
            if ((linodeDetails.backups_enabled === true) === enabling) {
                return { ok: false, status: 409, message: enabling ? "Backups are already enabled." : "Backups are not enabled." };
            }
            const addOn = await backupHourlyRate(supabase, { ...server, details: current.details });
            const oldRate = Number(current.hourly_cost);
            const newHourly = Number((oldRate + (enabling ? 1 : -1) * (addOn ?? 0)).toFixed(5));
            if (!addOn || !Number.isFinite(oldRate) || oldRate <= 0 || newHourly <= 0 ||
                !current.billing_service_id) {
                return { ok: false, status: 409, message: "Unable to verify the backup rate. Contact support before changing this subscription." };
            }
            if (enabling && !await BillingCredits.hasSufficientBalance(user.id, newHourly)) {
                return { ok: false, status: 402, message: `You need at least $${newHourly.toFixed(5)} to enable backups.` };
            }
            if (enabling) await enableLinodeBackups(row);
            else await cancelLinodeBackups(row);

            const update = await supabase.from("servers").update({
                hourly_cost: newHourly,
                monthly_cost: Number((newHourly * HOURS_IN_MONTH).toFixed(2)),
                details: {
                    ...current.details,
                    linode: {
                        ...linodeDetails,
                        backups_enabled: enabling,
                        backups_hourly_usd: enabling ? addOn : null,
                        backups_plan_type: enabling ? linodeTypeIdFromSlug(server.plan_slug) : null,
                    },
                },
            }).eq("id", serverId).eq("owner_id", user.id).eq("linode_id", server.linode_id)
                .eq("hourly_cost", current.hourly_cost).eq("plan_slug", current.plan_slug)
                .select("id").maybeSingle();
            if (update.error || !update.data) {
                await audit("backups.reconciliation_required", { enabled: enabling, addOn, newHourly });
                return { ok: false, status: 502, message: "The backup service changed, but the billing update could not be confirmed. Contact support before retrying." };
            }
            // The v2 sweep reads the saved hourly_cost. Preserve the legacy
            // active_compute rate for readers still using that projection.
            await BillingCredits.rerateActiveCompute({
                serviceId: current.billing_service_id,
                hourlyRate: newHourly,
            }).catch(e => console.error("[VM Backups] legacy rate update failed:", e));
            await audit(enabling ? "backups.enable" : "backups.cancel", { addOn, newHourly });
            try {
                await NotificationService.create(
                    createServiceNotification({
                        userId: user.id, serviceType: "compute", action: "updated",
                        serviceName: String(server.name ?? `Server #${serverId}`),
                        serviceId: String(serverId),
                        metadata: { operation: enabling ? "backups_enabled" : "backups_cancelled" },
                    })
                );
            } catch {}
            return { ok: true, status: 200, data: { enabled: enabling, hourlyUSD: newHourly } };
        }

        if (linodeDetails.backups_enabled !== true) {
            return { ok: false, status: 409, message: "Backups are not enabled." };
        }

        if (action === "snapshot") {
            const snapshotLabel =
                String(label || "").trim() || `manual-${new Date().toISOString().slice(0, 10)}`;
            if (snapshotLabel.length > 64) {
                return { ok: false, status: 400, message: "Snapshot label is too long." };
            }
            await takeLinodeSnapshot(row, snapshotLabel);
            audit("backups.snapshot", { label: snapshotLabel });
            return { ok: true, status: 200, data: { snapshot: snapshotLabel } };
        }

        const backupId = Number(rawBackupId);
        if (!Number.isSafeInteger(backupId) || backupId <= 0) {
            return { ok: false, status: 400, message: "A valid backup ID is required." };
        }
        if (!await verifyLinodeRestore(row, backupId, user.id)) {
            return { ok: false, status: 409, message: "That restore point is unavailable or the server is busy. Refresh before trying again." };
        }
        const overwriteFinal = overwrite !== false;
        const restoreLinodeId = server.linode_id;
        const started = new Date().toISOString();
        const restoringDetails = {
            ...current.details,
            provisioning: {
                stage: "restoring", progress: 10, message: "Restoring your backup…", started_at: started,
                backup_id: backupId,
            },
        };
        // Claim the operation before sending a destructive request. A second
        // concurrent request can't claim a VM that is already provisioning.
        const claim = await supabase.from("servers")
            .update({ status: "provisioning", details: restoringDetails })
            .eq("id", serverId).eq("linode_id", restoreLinodeId).eq("owner_id", user.id)
            .eq("status", current.status).select("id").maybeSingle();
        if (claim.error || !claim.data) {
            return { ok: false, status: 409, message: "The server is busy. Refresh and check its state." };
        }

        const record = async (db: SupabaseClient, changes: Record<string, unknown>) => {
            const saved = await db.from("servers").update(changes)
                .eq("id", serverId).eq("linode_id", restoreLinodeId).eq("owner_id", user.id)
                .eq("status", "provisioning").eq("details->provisioning->>started_at", started)
                .select("id").maybeSingle();
            return !saved.error && !!saved.data;
        };
        const uncertain = {
            details: { ...restoringDetails, provisioning: {
                ...restoringDetails.provisioning, stage: "verifying",
                message: "Restore status is unconfirmed. Contact support before retrying.",
            } },
        };
        try {
            await restoreLinodeBackup(row, backupId, overwriteFinal);
        } catch (e) {
            const status = (e as LinodeError).status;
            // A timeout or server error can follow an accepted job. Never
            // invite an immediate retry when the outcome is unknown.
            if (status && status >= 400 && status < 500 && status !== 408) {
                await record(supabase, { status: current.status, details: current.details });
                throw e;
            }
            await record(supabase, uncertain);
            await audit("backups.restore_unconfirmed", { backupId });
            return { ok: false, status: 502, message: uncertain.details.provisioning.message };
        }
        await audit("backups.restore", { backupId, overwrite: overwriteFinal });
        after(async () => {
            const svc = await createWorkerClient();
            try {
                const poll = await waitForLinodeRestore(restoreLinodeId);
                if (!poll.ok || !poll.instance) {
                    await record(svc, uncertain);
                    await audit("backups.restore_unconfirmed", { backupId });
                    return;
                }
                const finalStatus = poll.instance.status === "running" ? "running" : "stopped";
                const persisted = await record(svc, {
                    status: finalStatus,
                    details: {
                        ...restoringDetails,
                        provisioning: {
                            stage: "complete", progress: 100, started_at: started,
                            completed_at: new Date().toISOString(),
                            message: finalStatus === "stopped"
                                ? "Backup restored. Start the server when you're ready." : "Backup restored.",
                        },
                    },
                });
                if (!persisted) {
                    console.error("[VM Restore] Could not confirm status update", serverId);
                    return;
                }
                await NotificationService.create(createServiceNotification({
                    userId: user.id, serviceType: "compute", action: "updated",
                    serviceName: String(server.name ?? `Server #${serverId}`),
                    serviceId: String(serverId),
                    metadata: { operation: "backup_restored", backupId },
                }));
            } catch (e) {
                console.error("[VM Restore] Post-restore sync failed", serverId, e instanceof Error ? e.message : e);
                await record(svc, uncertain);
            }
        });
        return { ok: true, status: 202, data: { restoring: true } };
    } catch (e) {
        return mapLinodeFlowError(e, "Backup operation failed");
    }
}
