// Linode create pipeline — the resell counterpart of the inline Proxmox flow
// in app/api/services/compute/vms/create/route.ts. The route dispatches here
// when platform_settings.compute_provider === 'linode'.
//
// Sequence (billing semantics identical to the Proxmox path):
//   validate → reserveProvision (journaled 1h hold) → POST /linode/instances →
//   INSERT servers row (status=provisioning) → respond →
//   after(): poll until running → settleProvision  (or teardown + releaseProvision)
//
// The customer rate is FROZEN here: max(regional hourly × markup, floor)
// (+ backups add-on when enabled) — upstream price drift never re-prices a
// running server.

import { createComputeInstanceSchema } from "@/lib/validation/compute";
import { HOURS_IN_MONTH } from "@/lib/pricing/hours";
import { after } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";

import { LinodeClient } from "@/lib/services/linode/client";
import type {
    LinodeCreateInstanceRequest,
    LinodeError,
    LinodeInstance,
} from "@/lib/services/linode/types";
import {
    findLinodeImage,
    findLinodePlan,
    findLinodeRegion,
    getLinodeCatalog,
    isTypeAvailableInRegion,
    resolveLinodePlanPrice,
} from "@/lib/pricing/linode-catalog";
import { getLinodeDeployEnabled } from "@/lib/admin/platform-settings";
import {
    reserveProvision,
    settleProvision,
    releaseProvision,
} from "@/config/billing-flow";
import { BillingCredits } from "@/lib/billing/credits";
import { normalizePlanKey } from "@/lib/billing/meters";
import { destroyServer } from "@/lib/services/compute/server-lifecycle";
import { sendServiceEventEmail } from "@/lib/services/shared/service-event-email";
import { NotificationService, createServiceNotification } from "@/lib/notifications/service";
import { deleteLinodeInstance, pollLinodeInstance } from "./lifecycle";
import { sanitizeProviderMessage } from "./errors";
import { vmProvisionHold } from "./provision-hold";
import { backupSourceFailure, verifyBackupDeployment } from "./backup-source";

const PROVISION_TIMEOUT_MS = 10 * 60_000;
const LINODE_PLAN_SLUG_PREFIX = "linode:";

/** shared|dedicated column on servers — Linode classes fold into the two tiers. */
function tierForClass(cls: string): "shared" | "dedicated" {
    return cls === "nanode" || cls === "standard" ? "shared" : "dedicated";
}

/**
 * Linode label rules: 3–64 chars of [a-zA-Z0-9._-], alphanumeric at both ends.
 * Labels are unique per account (shared reseller token!), so a short random
 * suffix is always appended.
 */
export function buildLinodeLabel(requested: string): string {
    const suffix = `-${Math.random().toString(36).slice(2, 7)}`;
    let base = requested
        .replace(/[^a-zA-Z0-9._-]+/g, "-")
        .replace(/-{2,}/g, "-")
        .replace(/^[^a-zA-Z0-9]+/, "")
        .replace(/[^a-zA-Z0-9]+$/, "");
    if (base.length < 3) base = `srv-${base}`.replace(/-+$/, "");
    base = base.slice(0, 64 - suffix.length).replace(/[^a-zA-Z0-9]+$/, "");
    return `${base}${suffix}`;
}

/** Server-side floor for Linode's root password policy (UI enforces stronger). */
export function validateRootPassword(pass: string): string | null {
    if (pass.length < 11 || pass.length > 128) {
        return "Root password must be 11-128 characters long.";
    }
    const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^a-zA-Z0-9]/].filter((re) =>
        re.test(pass)
    ).length;
    if (classes < 2) {
        return "Root password must contain at least two of: uppercase letters, lowercase letters, numbers, punctuation.";
    }
    // The provider runs its own strength check on top of length and character
    // classes, and rejects repetitive passwords. "Qa1!aaaaaaaaaa" satisfies
    // every rule above — and the deploy form's own hints — yet is refused
    // upstream, so the customer only finds out after a full round trip.
    // Catch the obvious case here instead.
    if (/(.)\1{3,}/.test(pass)) {
        return "Root password must not repeat the same character four or more times in a row.";
    }
    return null;
}

function mapLinodeErrorToResponse(le: LinodeError): Response {
    switch (le.code) {
        case "CAPACITY":
            return Response.json(
                { ok: false, error: "This plan is out of stock in the selected region. Please pick a different region or plan." },
                { status: 409 }
            );
        case "INVALID":
            return Response.json(
                {
                    ok: false,
                    error: sanitizeProviderMessage(
                        le.message,
                        "We couldn't create your server with those settings. Please review and try again."
                    ),
                },
                { status: 400 }
            );
        case "RATE_LIMIT":
            return Response.json(
                { ok: false, error: "The provisioning service is busy. Please try again in a moment." },
                { status: 429 }
            );
        case "AUTH":
            console.error("[Linode Create] provider auth failed");
            return Response.json(
                { ok: false, error: "The provisioning service is temporarily unavailable. Please try again later." },
                { status: 503 }
            );
        default:
            console.error("[Linode Create] provider error:", le.code);
            return Response.json(
                { ok: false, error: "Unable to create your server right now. Please try again later." },
                { status: 502 }
            );
    }
}

export interface LinodeCreateArgs {
    user: { id: string; email?: string | null };
    body: Record<string, unknown>;
    supabase: SupabaseClient;
    requestKey?: string | null;
    idempComplete: ((data: unknown) => Promise<void>) | null;
}

export async function handleLinodeCreate({
    user,
    body,
    supabase,
    idempComplete,
    requestKey,
}: LinodeCreateArgs): Promise<Response> {
    // Kill-switch blocks CREATE only; day-2 ops on existing rows keep working.
    if (!(await getLinodeDeployEnabled())) {
        return Response.json(
            { ok: false, error: "New server deployments are temporarily disabled. Please try again later." },
            { status: 503 }
        );
    }

    // ── Parse + basic validation ─────────────────────────────────────────────
    const parsed = createComputeInstanceSchema.safeParse({
        ...body,
        type: body.type ?? body.planSlug,
        image: body.image ?? body.os,
        label: body.label ?? body.hostname,
        root_pass: body.root_pass ?? body.sshPassword,
    });
    if (!parsed.success) {
        return Response.json({ ok: false, error: parsed.error.issues[0].message }, { status: 400 });
    }
    const { region, type: rawType, image: imageId, label: requestedLabel, backup_source: backup,
        root_pass: rootPass, user_data: userData, expected_hourly_usd: expectedHourly } = parsed.data;
    const typeId = rawType.startsWith(LINODE_PLAN_SLUG_PREFIX)
        ? rawType.slice(LINODE_PLAN_SLUG_PREFIX.length)
        : rawType;
    const backupsEnabled = parsed.data.backups_enabled === true;
    const diskEncryption = parsed.data.disk_encryption !== false;
    const sshKeyIds = [...new Set(parsed.data.ssh_key_ids ?? [])];
    const passError = backup ? null : validateRootPassword(rootPass ?? "");
    if (passError) return Response.json({ ok: false, error: passError }, { status: 400 });

    // ── Catalog validation (region / plan / image / availability) ───────────
    const catalog = await getLinodeCatalog(supabase);
    const catalogRegion = findLinodeRegion(catalog, region);
    if (!catalogRegion || catalogRegion.status !== "ok") {
        return Response.json(
            { ok: false, error: "This region is currently unavailable. Please select a different region." },
            { status: 404 }
        );
    }
    const plan = findLinodePlan(catalog, typeId);
    if (!plan) {
        return Response.json({ ok: false, error: "Select a currently available plan." }, { status: 400 });
    }
    // Do not infer an OS from the source VM. It may have been rebuilt
    // since the restore point, and the backup contains no OS identifier.
    const image = backup ? { id: null, label: "Restored backup", sizeMB: 0 }
        : findLinodeImage(catalog, imageId!);
    if (!image) {
        return Response.json({ ok: false, error: "Select a currently available image." }, { status: 400 });
    }
    if (!isTypeAvailableInRegion(catalog, typeId, region)) {
        return Response.json(
            { ok: false, error: "This plan is out of stock in the selected region." },
            { status: 409 }
        );
    }

    if (image.sizeMB > plan.diskGB * 1024) {
        return Response.json({ ok: false, error: "The image needs more storage. Choose a larger plan." }, { status: 400 });
    }
    const supportsDiskEncryption = catalogRegion.capabilities.includes("Disk Encryption");
    if (parsed.data.disk_encryption && !supportsDiskEncryption) {
        return Response.json({ ok: false, error: "Disk encryption is unavailable in this region." }, { status: 409 });
    }

    // Reprice at submission before taking funds or creating paid resources.
    const price = resolveLinodePlanPrice(plan, region);
    if (backupsEnabled && (!catalogRegion.capabilities.includes("Backups") ||
        price.backupsHourlyUSD == null || !(price.backupsHourlyUSD > 0))) {
        return Response.json({ ok: false, error: "Backups are unavailable for this plan and region." }, { status: 409 });
    }
    const backupsHourly = backupsEnabled ? price.backupsHourlyUSD ?? 0 : 0;
    const hourlyCost = Number((price.hourlyUSD + backupsHourly).toFixed(5));
    const monthlyCost = Number((hourlyCost * HOURS_IN_MONTH).toFixed(2));
    if (!(price.hourlyUSD > 0) || !Number.isFinite(hourlyCost)) {
        return Response.json({ ok: false, error: "Pricing is unavailable. Choose another plan." }, { status: 503 });
    }
    if (expectedHourly != null && hourlyCost !== Number(expectedHourly.toFixed(5))) {
        return Response.json({ ok: false, error: "The hourly price changed. Refresh the page and review the new price before deploying." }, { status: 409 });
    }

    // Region metadata is synced locally. Image capabilities are not stored,
    // so only opted-in deployments need a read for this specific public image.
    if (userData) {
        if (!catalogRegion.capabilities.includes("Metadata")) {
            return Response.json({ ok: false, error: "Cloud-init is unavailable in this region." }, { status: 409 });
        }
        try {
            const info = await LinodeClient.get<{ is_public: boolean; capabilities?: string[] }>(
                `/images/${image.id}`
            );
            if (!info.is_public || !info.capabilities?.includes("cloud-init")) {
                return Response.json({ ok: false, error: "This image does not support cloud-init. Select another image or turn off cloud-init." }, { status: 409 });
            }
        } catch {
            return Response.json({ ok: false, error: "Could not verify cloud-init support for this image. Try again shortly." }, { status: 503 });
        }
    }

    // ── Resolve SSH keys ─────────────────────────────────────────────────────
    let authorizedKeys: string[] = [];
    if (sshKeyIds.length > 0) {
        const { data: keys, error: keysError } = await supabase
            .from("user_ssh_keys")
            .select("id, public_key")
            .eq("user_id", user.id)
            .in("id", sshKeyIds);
        if (keysError) {
            return Response.json(
                { ok: false, error: "Unable to load your SSH keys. Please try again." },
                { status: 500 }
            );
        }
        if ((keys?.length ?? 0) !== sshKeyIds.length) {
            return Response.json(
                { ok: false, error: "One or more selected SSH keys no longer exist." },
                { status: 400 }
            );
        }
        authorizedKeys = (keys ?? []).map((k) => String(k.public_key).trim());
        // Touch last_used_at (best-effort).
        supabase
            .from("user_ssh_keys")
            .update({ last_used_at: new Date().toISOString() })
            .in("id", sshKeyIds)
            .then(() => {}, () => {});
    }

    if (backup) {
        try {
            await verifyBackupDeployment(supabase, user.id, backup, region, typeId);
        } catch (error) {
            return backupSourceFailure(error);
        }
    }

    // Correlate a lost provider response using only the generated label.
    const label = buildLinodeLabel(requestedLabel);
    const reservationResult = await reserveProvision({
        userId: user.id,
        initialCost: 0,
        hourlyRate: hourlyCost,
        hold: vmProvisionHold(supabase, user.id, label, requestKey),
    });
    const reservation = reservationResult.reservation;
    if (!reservationResult.ok) {
        if (reservationResult.reason === "duplicate") {
            return Response.json({ ok: false, error: "This request already exists. Check your server list before retrying." }, { status: 409 });
        }
        if (reservationResult.reason === "unavailable") {
            return Response.json({ ok: false, error: "Unable to confirm the billing reservation. Check your server list before retrying." }, { status: 503 });
        }
        return Response.json(
            { ok: false, error: `Insufficient balance. You need at least $${hourlyCost.toFixed(5)} to create this server.` },
            { status: 402 }
        );
    }

    // ── Create the instance ──────────────────────────────────────────────────
    const shared = {
        region,
        type: typeId,
        label,
        backups_enabled: backupsEnabled,
        tags: ["panel", `owner:${user.id}`],
        disk_encryption: supportsDiskEncryption ? (diskEncryption ? "enabled" : "disabled") : undefined,
    } satisfies Omit<LinodeCreateInstanceRequest, "image" | "root_pass">;
    const createPayload = backup ? { ...shared, backup_id: backup.backup_id } : {
        ...shared,
        image: imageId!,
        root_pass: rootPass!,
        ...(userData ? { metadata: { user_data: Buffer.from(userData, "utf8").toString("base64") } } : {}),
        ...(authorizedKeys.length > 0 ? { authorized_keys: authorizedKeys } : {}),
    };

    let instance: LinodeInstance;
    try {
        instance = await LinodeClient.post<LinodeInstance>("/linode/instances", createPayload);
    } catch (e) {
        const status = (e as LinodeError).status;
        const declined = !!status && [400, 401, 403, 404, 409, 422, 429].includes(status);
        await releaseProvision(reservation, declined ? "failed" : "review");
        if (!declined) {
            return Response.json({ ok: false, error: "Creation was not confirmed. Check your server list and contact support before retrying." }, { status: 503 });
        }
        // Never echo provider errors containing initialization data.
        if (backup && (e as LinodeError).code === "INVALID") {
            return Response.json({ ok: false, error: "Unable to restore this backup. Refresh the restore points and check the destination plan." }, { status: 409 });
        }
        if (userData && (e as LinodeError).code === "INVALID") {
            return Response.json({ ok: false, error: "Review your cloud-init data and server settings, then try again." }, { status: 400 });
        }
        return mapLinodeErrorToResponse(e as LinodeError);
    }

    const ipPrimary = instance.ipv4?.[0] ?? null;
    const provisioningStarted = new Date().toISOString();
    const linodeDetails = {
        type: typeId,
        class: plan.class,
        image: image.id,
        ...(backup ? { restored_from_server_id: backup.server_id } : {}),
        image_label: image.label,
        region,
        region_label: catalogRegion.label,
        ipv6: instance.ipv6,
        has_user_data: Boolean(userData),
        backups_enabled: backupsEnabled,
        disk_encryption: supportsDiskEncryption ? diskEncryption : false,
        backups_hourly_usd: backupsHourly || null,
        backups_plan_type: backupsEnabled ? typeId : null,
        list_hourly_usd: price.listHourlyUSD,
    };

    // ── Reserve the DB row (realtime UI tracks details.provisioning) ────────
    let reservationId: number | null = null;
    let billingServiceId: string | null = null;
    try {
        const { data: inserted, error: insertErr } = await supabase
            .from("servers")
            .insert({
                provider: "linode",
                linode_id: instance.id,
                vmid: null,
                node: null,
                name: label,
                ip: ipPrimary,
                os: image.label,
                location: region,
                cpu_cores: plan.vcpus,
                memory_mb: plan.memoryMB,
                disk_gb: plan.diskGB,
                tier: tierForClass(plan.class),
                plan_slug: `${LINODE_PLAN_SLUG_PREFIX}${typeId}`,
                status: "provisioning",
                details: {
                    linode: linodeDetails,
                    provisioning: {
                        stage: "allocating",
                        progress: 15,
                        message: "Provisioning your server...",
                        started_at: provisioningStarted,
                    },
                },
                owner_id: user.id,
                owner_email: user.email || null,
                hourly_cost: hourlyCost,
                monthly_cost: monthlyCost,
                billing_start: new Date().toISOString(),
            })
            .select("id, billing_service_id")
            .single();

        if (insertErr) throw new Error(insertErr.message);
        reservationId = (inserted as { id?: number })?.id ?? null;
        billingServiceId = (inserted as { billing_service_id?: string })?.billing_service_id ?? null;
        if (reservationId == null) throw new Error("Missing server identity.");
    } catch (e) {
        // Orphan prevention: the instance exists but we can't track it — remove it.
        console.error("[Linode Create] DB reservation failed:", e instanceof Error ? e.message : e);
        const removed = await deleteLinodeInstance(instance.id).then(() => true, () => false);
        await releaseProvision(reservation, removed ? "failed" : "review");
        if (!removed) {
            console.error("[VM Create] Unconfirmed cleanup for provider instance", instance.id);
            return Response.json({ ok: false, error: "Server cleanup needs review. Contact support before retrying." }, { status: 503 });
        }
        return Response.json(
            { ok: false, error: "Unable to reserve your server. Please try again later." },
            { status: 500 }
        );
    }

    const serverId = reservationId;

    const updateStage = async (stage: string, progress: number, message: string, extra?: Record<string, unknown>) => {
        if (serverId == null) return;
        try {
            await supabase
                .from("servers")
                .update({
                    details: {
                        linode: linodeDetails,
                        provisioning: {
                            stage,
                            progress,
                            message,
                            started_at: provisioningStarted,
                            updated_at: new Date().toISOString(),
                        },
                    },
                    ...(extra ?? {}),
                })
                .eq("id", serverId)
                .eq("status", "provisioning");
        } catch {
            /* realtime progress is best-effort */
        }
    };

    // ── Background: poll to running, then settle billing ────────────────────
    after(async () => {
        let settled = false;
        let liveIp = ipPrimary;
        try {
            const poll = await pollLinodeInstance(instance.id, {
                until: new Set(["running"]),
                // Large backups can take considerably longer than image deploys.
                timeoutMs: backup ? 60 * 60_000 : PROVISION_TIMEOUT_MS,
                onTick: async (i) => {
                    if (backup && (i.status === "restoring" || i.status === "provisioning")) {
                        await updateStage("restoring", 45, "Restoring your backup...");
                    } else if (i.status === "provisioning") {
                        await updateStage("provisioning", 45, "Deploying the image...");
                    } else if (i.status === "booting") {
                        await updateStage("booting", 80, "Booting your server...");
                    }
                },
            });

            if (!poll.ok || !poll.instance) {
                throw new Error(poll.timedOut ? "Provisioning timed out." : "Provisioning did not complete.");
            }

            // Register the actual hourly meter before telling the customer the
            // VM is ready. A failed registration must leave the hold refundable.
            const live = poll.instance;
            if (serverId == null || !billingServiceId) {
                throw new Error("Provisioning record has no billing identity.");
            }
            liveIp = live.ipv4?.[0] ?? ipPrimary;
            const { data: pending, error: pendingError } = await supabase
                .from("servers")
                .update({ ip: liveIp })
                .eq("id", serverId)
                .eq("status", "provisioning")
                .select("id")
                .maybeSingle();
            if (pendingError || !pending) {
                throw new Error("Could not verify the pending deployment.");
            }
            await settleProvision({
                reservation,
                initialCost: 0,
                hourlyRate: hourlyCost,
                serviceId: billingServiceId,
                serviceType: "compute",
                requireMeter: true,
                planKey: normalizePlanKey(`${LINODE_PLAN_SLUG_PREFIX}${typeId}`),
                addActive: BillingCredits.addActiveCompute,
            });
            settled = true;
            const { data: running, error: runningError } = await supabase
                .from("servers")
                .update({
                    status: "running",
                    details: {
                        linode: { ...linodeDetails, ipv6: live.ipv6 },
                        provisioning: {
                            stage: "complete",
                            progress: 100,
                            message: "Server is ready.",
                            started_at: provisioningStarted,
                            completed_at: new Date().toISOString(),
                        },
                    },
                })
                .eq("id", serverId)
                .eq("status", "provisioning")
                .select("id")
                .maybeSingle();
            if (runningError || !running) {
                // A timed-out write may actually have committed. Verify before
                // treating this as a failure or sending a readiness notification.
                const { data, error } = await supabase.from("servers")
                    .select("status").eq("id", serverId).maybeSingle();
                if (error || data?.status !== "running") {
                    throw new Error("Unable to finalize the server record.");
                }
            }
        } catch (error) {
            console.error("[VM Create] Provisioning failed", serverId, error instanceof Error ? error.message : "Unknown error");
            // A settled VM may be live even when the final database write
            // timed out. Keep the mapping and meter for operator recovery.
            if (settled) {
                await updateStage("verifying", 95, "Server state needs verification. Contact support before retrying.");
                await sendServiceEventEmail({
                    userEmail: user.email, serviceType: "Virtual Server", serviceName: label,
                    event: "failed", errorMessage: "We could not confirm the final server status. Contact support before retrying.",
                    actionPath: "/dashboard/services/compute/vps",
                });
                return;
            }
            // destroyServer retains the mapping when upstream cleanup fails.
            const cleanup = serverId == null
                ? await deleteLinodeInstance(instance.id).then(() => true, () => false)
                : await destroyServer(Number(serverId)).then(result => result.success, () => false);
            await releaseProvision(reservation, cleanup ? "failed" : "review");
            if (!cleanup) {
                console.error("[VM Create] Operator cleanup required for server", serverId);
                await updateStage("failed", 0, "Deployment could not be confirmed. Contact support before retrying.");
            }
            await sendServiceEventEmail({
                userEmail: user.email,
                serviceType: "Virtual Server",
                serviceName: label,
                event: "failed",
                errorMessage: cleanup
                    ? "We couldn't finish your deployment. Please try again."
                    : "We couldn't confirm server cleanup. Please contact support before retrying.",
                actionPath: "/dashboard/services/compute/vps",
            });
            await NotificationService.create(createServiceNotification({
                userId: user.id, serviceType: "compute", action: "failed", serviceName: label,
                serviceId: String(serverId), error: "Server deployment failed. Check the server list for its current status.",
            })).catch(() => {});
            return;
        }

        // Notifications are deliberately outside the compensating path.
        await sendServiceEventEmail({
            userEmail: user.email,
            serviceType: "Virtual Server",
            serviceName: label,
            event: "ready",
            items: [
                { label: "Region", value: catalogRegion.label },
                { label: "IP address", value: String(liveIp ?? "pending") },
                { label: "Operating system", value: image.label },
                {
                    label: "Specs",
                    value: `${plan.vcpus} vCPU · ${Math.round(plan.memoryMB / 1024)} GB RAM · ${plan.diskGB} GB disk`,
                },
            ],
            actionPath: `/dashboard/services/compute/vps/${serverId}`,
        });
        try {
            await NotificationService.create(
                createServiceNotification({
                    userId: user.id,
                    serviceType: "compute",
                    action: "created",
                    serviceName: label,
                    serviceId: serverId != null ? String(serverId) : undefined,
                    metadata: { region: catalogRegion.label, ip: liveIp },
                })
            );
        } catch {}
    });

    // ── Immediate response — client tracks progress via Supabase realtime ───
    const successResponse = {
        ok: true,
        serverId,
        name: label,
        ip: ipPrimary,
        os: image.label,
        region,
        specs: { cpuCores: plan.vcpus, memoryMB: plan.memoryMB, diskGB: plan.diskGB },
        status: "provisioning",
        pricing: {
            hourlyCost,
            monthlyCost,
            initialCharge: hourlyCost,
            backupsHourly: backupsHourly || 0,
        },
        ssh: backup ? null : { username: "root", port: 22 },
    };

    if (idempComplete) {
        await idempComplete(successResponse).catch(() => {});
    }

    return Response.json(successResponse);
}
