// Linode ↔ servers-table reconciliation.
//
// A resold fleet drifts in three ways:
//   1. Instances on the Linode account that no servers row tracks (a create
//      crashed between POST /linode/instances and the DB insert, or a manual
//      console action). These bill the PLATFORM invisibly — reported for a
//      human decision, never auto-deleted.
//   2. servers rows whose instance is gone upstream (deleted from the Linode
//      console, or a teardown that removed the instance but died before row
//      cleanup). These bill the CUSTOMER for nothing — the row is flagged
//      status='error' and the active_compute meter is closed.
//   3. A power request succeeded upstream but the app process restarted before
//      it could save the observed status. Repair only settled power states.
//
// Instances without the 'panel' tag are counted but NEVER touched: the account
// may host manually created machines that are not ours to manage.
//
// Intended cadence: every ~6h via /api/internal/linode/reconcile (cron) or
// on demand via /api/admin/linode/reconcile. Callers hold the Redis NX lock.

import { LinodeClient } from "@/lib/services/linode/client";
import type { LinodeInstance } from "@/lib/services/linode/types";
import { createServiceClient } from "@/lib/supabase/server";
import { closeActiveBilling } from "@/config/billing-flow";
import { BillingCredits } from "@/lib/billing/credits";
import { recoverComputeOperations } from "@/lib/billing/compute-recovery";

/** Tag stamped on every instance the panel creates (see providers/linode/create.ts). */
const PANEL_TAG = "panel";

/**
 * Ignore anything younger than this on BOTH sides. The instance list and the
 * rows query are two non-atomic snapshots: a create that lands between them
 * would otherwise be flagged (instance without row, or row whose instance
 * missed the earlier instances snapshot) and — for rows — get its billing
 * incorrectly closed. 15 minutes comfortably covers any in-flight create.
 */
const RECONCILE_GRACE_MS = 15 * 60_000;

/**
 * Refuse the orphan pass when this share of tracked rows looks orphaned at
 * once — see the safety valve below. Tuned to never trip on real drift (which
 * arrives a row at a time) while catching a fleet-wide visibility loss.
 */
const ORPHAN_ABORT_RATIO = 0.5;
/** …but only once there are enough rows for the ratio to mean anything. */
const ORPHAN_ABORT_MIN = 3;

/**
 * Whether an orphan sweep looks like real drift or like lost visibility.
 * Exported so the threshold is covered by tests rather than only by the live
 * job, where the dangerous case is precisely the one you cannot rehearse.
 */
export function shouldAbortOrphanPass(
    candidateCount: number,
    trackedRowCount: number
): boolean {
    return (
        candidateCount >= ORPHAN_ABORT_MIN &&
        candidateCount >= trackedRowCount * ORPHAN_ABORT_RATIO
    );
}

export interface UntrackedLinodeInstance {
    linodeId: number;
    label: string;
    region: string;
    created: string;
}

export interface ReconcileReport {
    /** Every instance on the Linode account. */
    instancesTotal: number;
    /** Instances tagged 'panel' (ours). */
    panelInstances: number;
    /** Instances WITHOUT the 'panel' tag — counted only, never touched. */
    foreignInstances: number;
    /** servers rows with provider='linode'. */
    trackedRows: number;
    /** Panel-tagged instances older than the grace window with no servers row. */
    untracked: UntrackedLinodeInstance[];
    /** servers.id of rows flagged error because their instance is gone upstream. */
    orphanedRows: number[];
    /** Orphaned rows whose status update or billing close threw (needs a human). */
    orphanedRowErrors: number;
    /**
     * True when the orphan pass was skipped because implausibly many rows
     * looked orphaned at once — almost always a token/visibility problem
     * rather than a vanished fleet. Nothing was mutated; investigate.
     */
    orphanPassAborted: boolean;
    /** How many rows *would* have been flagged, reported even when aborted. */
    orphanCandidates: number;
    /** Stable inventory power states corrected after fresh provider reads. */
    powerStateRepairs: number[];
    powerStateErrors: number;
    powerStateDeferred: number;
    recovery: Awaited<ReturnType<typeof recoverComputeOperations>> | null;
    durationMs: number;
}

interface LinodeServerRow {
    id: number;
    linode_id: number | null;
    owner_id: string | null;
    billing_service_id: string | null;
    status: string | null;
    billing_end: string | null;
    created_at: string | null;
}

function olderThanGrace(iso: string | null | undefined, now: number): boolean {
    if (!iso) return true; // unparseable/missing timestamp — treat as old
    const t = new Date(iso.endsWith("Z") || /[+-]\d{2}:?\d{2}$/.test(iso) ? iso : `${iso}Z`).getTime();
    if (!Number.isFinite(t)) return true;
    return now - t > RECONCILE_GRACE_MS;
}

// In-flight, suspended, provisioning, error and terminal rows belong to other
// workflows. Only a matching, managed owner can have a stable state repaired.
function powerCorrection(row: LinodeServerRow, instance: LinodeInstance | undefined) {
    if (!row.owner_id || row.billing_end || !instance || instance.id !== Number(row.linode_id)) return null;
    const tags = instance.tags ?? [];
    if (!tags.includes(PANEL_TAG) || !tags.includes(`owner:${row.owner_id}`)) return null;
    if (row.status === "stopped" && instance.status === "running") return "running";
    if (row.status === "running" && (instance.status === "offline" || instance.status === "stopped")) return "stopped";
    return null;
}

/** Reconcile inventory without ever issuing a provider mutation. */
export async function reconcileLinodeInstances(): Promise<ReconcileReport> {
    const startedAt = Date.now();

    // Instances FIRST, rows second — see RECONCILE_GRACE_MS for why order matters.
    const instances = await LinodeClient.getAllPages<LinodeInstance>("/linode/instances");

    const supabase = await createServiceClient();
    const rows: LinodeServerRow[] = [];
    const pageSize = 500;
    for (;;) {
        // Keyset pagination keeps VMs beyond PostgREST's default cap in scope.
        let query = supabase.from("servers")
            .select("id, linode_id, owner_id, billing_service_id, status, created_at, billing_end")
            .eq("provider", "linode").order("id").limit(pageSize);
        if (rows.length) query = query.gt("id", rows[rows.length - 1].id);
        const { data, error } = await query;
        if (error) throw new Error(`[linode-reconcile] servers query failed: ${error.message}`);
        rows.push(...(data ?? []) as LinodeServerRow[]);
        if (!data || data.length < pageSize) break;
    }

    const trackedLinodeIds = new Set<number>();
    for (const row of rows) {
        if (row.linode_id != null) trackedLinodeIds.add(Number(row.linode_id));
    }
    const liveInstances = new Map(instances.map((i) => [i.id, i]));

    // ── 1. Untracked panel instances (platform pays, nobody is billed) ──────
    const now = Date.now();
    const panel = instances.filter((i) => (i.tags ?? []).includes(PANEL_TAG));
    const foreignInstances = instances.length - panel.length;

    const untracked: UntrackedLinodeInstance[] = panel
        .filter((i) => !trackedLinodeIds.has(i.id) && olderThanGrace(i.created, now))
        .map((i) => ({
            linodeId: i.id,
            label: i.label,
            region: i.region,
            created: i.created,
        }));

    // ── 2. Orphaned rows (customer pays for a gone instance) ────────────────
    const orphanedRows: number[] = [];
    let orphanedRowErrors = 0;

    const activeRows = rows.filter(row => !row.billing_end && row.status !== "destroyed");
    const orphanCandidates = activeRows.filter(
        (row) =>
            row.linode_id != null &&
            !liveInstances.has(Number(row.linode_id)) &&
            olderThanGrace(row.created_at, now) // in-flight create race
    );

    // Safety valve. Every tracked row looks orphaned whenever the *input* is
    // wrong rather than the fleet: a rotated or re-scoped token that can no
    // longer see the instances it created, or an upstream page that came back
    // short. Acting on that closes every customer's meter and marks every
    // server errored in a single run — a billing incident that is tedious to
    // unwind. Genuine drift is a trickle; a flood means don't trust the input.
    const floodedWithOrphans = shouldAbortOrphanPass(orphanCandidates.length, activeRows.length);

    if (floodedWithOrphans) {
        console.error(
            `[linode-reconcile] ABORTED orphan pass: ${orphanCandidates.length} of ${activeRows.length} ` +
            `tracked rows appear orphaned (>= ${Math.round(ORPHAN_ABORT_RATIO * 100)}%). ` +
            `Refusing to close meters en masse — verify LINODE_TOKEN still sees the fleet ` +
            `(instances returned: ${instances.length}).`
        );
    }

    for (const row of floodedWithOrphans ? [] : orphanCandidates) {
        try {
            const { data: updated, error: updateError } = await supabase
                .from("servers")
                .update({ status: "error" })
                .eq("id", row.id).eq("provider", "linode").eq("linode_id", row.linode_id)
                .eq("status", row.status).is("billing_end", null)
                .select("id").maybeSingle();
            if (updateError) throw new Error(updateError.message);
            if (!updated) continue;

            // Both closes are idempotent. A failure is counted and retried on
            // the next reconciliation without collecting a legacy final debit.
            if (row.billing_service_id && row.owner_id) {
                await closeActiveBilling({
                    userId: row.owner_id,
                    serviceId: row.billing_service_id,
                    serviceType: "compute",
                    requireClosure: true,
                    closeActive: () =>
                        BillingCredits.closeActiveCompute({ serviceId: row.billing_service_id! }),
                });
            }

            orphanedRows.push(row.id);
        } catch (e) {
            orphanedRowErrors += 1;
            console.error(
                `[linode-reconcile] failed to reconcile orphaned server row ${row.id} (linode ${row.linode_id}):`,
                e instanceof Error ? e.message : e
            );
        }
    }

    // 3. A failed after() or process restart must not leave the dashboard
    // permanently stale. Re-read only mismatches: the fleet snapshot may
    // predate a power action completed while pages were being fetched.
    const powerStateRepairs: number[] = [];
    let powerStateErrors = 0;
    let powerStateDeferred = 0;
    for (const row of activeRows) {
        const linodeId = Number(row.linode_id);
        const target = powerCorrection(row, liveInstances.get(linodeId));
        if (!target) continue;
        // Leave headroom for route cleanup under the caller's 120s lock.
        if (floodedWithOrphans || Date.now() - startedAt >= 100_000) {
            powerStateDeferred++;
            continue;
        }
        try {
            const live = await LinodeClient.request<LinodeInstance>(
                "GET", `/linode/instances/${linodeId}`, undefined, { retry: false, timeout: 4_000 }
            );
            if (powerCorrection(row, live) !== target) {
                powerStateDeferred++;
                continue;
            }
            // A different operation or ownership change wins the race.
            const { data, error } = await supabase.from("servers").update({ status: target })
                .eq("id", row.id).eq("provider", "linode").eq("linode_id", linodeId)
                .eq("owner_id", row.owner_id).eq("status", row.status).is("billing_end", null)
                .select("id").maybeSingle();
            if (error) throw error;
            if (data) powerStateRepairs.push(row.id);
            else powerStateDeferred++;
        } catch {
            powerStateErrors++;
            console.error("[linode-reconcile] Could not verify power state for server", row.id);
        }
    }

    let recovery: ReconcileReport["recovery"] = null;
    if (!floodedWithOrphans && activeRows.some(row => row.status === "provisioning")) {
        try {
            recovery = await recoverComputeOperations(supabase, startedAt + 100_000);
        } catch {
            recovery = { errors: 1, repaired: 0, review: 0, deferred: 0, holdsToVerify: 0 };
            console.error("[linode-reconcile] Could not read pending compute operations");
        }
    }
    const report: ReconcileReport = {
        instancesTotal: instances.length,
        panelInstances: panel.length,
        foreignInstances,
        trackedRows: rows.length,
        untracked,
        orphanedRows,
        orphanedRowErrors,
        orphanPassAborted: floodedWithOrphans,
        orphanCandidates: orphanCandidates.length,
        powerStateRepairs,
        powerStateErrors,
        powerStateDeferred,
        recovery,
        durationMs: Date.now() - startedAt,
    };

    if (untracked.length > 0) {
        console.warn(
            `[linode-reconcile] ${untracked.length} untracked panel instance(s) billing the platform:`,
            untracked.map((u) => `${u.linodeId} (${u.label} @ ${u.region})`).join(", ")
        );
    }

    return report;
}
