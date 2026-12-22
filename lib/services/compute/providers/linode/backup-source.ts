import type { SupabaseClient } from "@supabase/supabase-js";
import { LinodeClient } from "@/lib/services/linode/client";
import type { LinodeBackup, LinodeInstance } from "@/lib/services/linode/types";

export interface BackupCandidate {
    id: number;
    name: string;
    region: string;
}

export interface BackupChoice {
    id: number;
    created: string;
    type: "auto" | "snapshot";
    minimumDiskMB: number;
    minimumMemoryMB: number;
    minimumCPUs: number;
}

type ProviderBackup = LinodeBackup & { region: string; available: boolean };
type SourceInstance = LinodeInstance & { backups: { enabled: boolean; available: boolean } };
type BackupList = {
    automatic: ProviderBackup[] | null;
    snapshot?: { current: ProviderBackup | null } | null;
};

export class BackupSourceError extends Error {
    constructor(message: string, readonly status = 409) {
        super(message);
    }
}

function invalidSource(): never {
    throw new BackupSourceError("The source server or backup is unavailable. Refresh and choose another restore point.");
}

function positive(value: number): boolean {
    return Number.isSafeInteger(value) && value > 0;
}

function eligibleChoice(backup: ProviderBackup, source: SourceInstance): BackupChoice | null {
    if (!positive(backup.id) || backup.available !== true || backup.status !== "successful" ||
        !backup.finished || !Number.isFinite(Date.parse(backup.created)) ||
        backup.region !== source.region || !backup.disks?.length ||
        !backup.disks.every(disk => positive(disk.size))) return null;
    const diskMB = backup.disks.reduce((total, disk) => total + disk.size, 0);
    if (!positive(diskMB)) return null;
    return {
        id: backup.id, created: backup.created, type: backup.type,
        // The source may have been resized since the backup was taken.
        minimumDiskMB: Math.max(source.specs.disk, diskMB),
        minimumMemoryMB: source.specs.memory,
        minimumCPUs: source.specs.vcpus,
    };
}

// Only IDs belonging to this customer's active servers are selectable. The
// actual restore eligibility is checked on selection AND immediately before
// provisioning. No account-wide provider inventory is requested.
export async function ownedBackupCandidates(db: SupabaseClient, owner: string): Promise<BackupCandidate[]> {
    const { data, error } = await db.from("servers").select("id,name,location")
        .eq("owner_id", owner).eq("provider", "linode").in("status", ["running", "stopped"])
        .not("linode_id", "is", null).order("name");
    if (error) throw new BackupSourceError("Could not load your servers.", 503);
    return (data ?? []).map(row => ({ id: Number(row.id), name: String(row.name), region: String(row.location) }));
}

export async function ownedRestorePoints(db: SupabaseClient, owner: string, serverId: number) {
    const { data: row, error } = await db.from("servers").select("linode_id,location")
        .eq("id", serverId).eq("owner_id", owner).eq("provider", "linode")
        .in("status", ["running", "stopped"]).maybeSingle();
    if (error) throw new BackupSourceError("Could not verify the source server.", 503);
    const id = Number(row?.linode_id);
    if (!positive(id) || !row?.location) invalidSource();

    const source = await LinodeClient.get<SourceInstance>(`/linode/instances/${id}`);
    const ownerTags = source.tags?.filter(tag => tag.startsWith("owner:")) ?? [];
    if (source.id !== id || source.region !== row.location || !source.tags?.includes("panel") ||
        ownerTags.length !== 1 || ownerTags[0] !== `owner:${owner}` ||
        !["running", "offline"].includes(source.status) ||
        !positive(source.specs?.disk) || !positive(source.specs?.memory) || !positive(source.specs?.vcpus)) {
        invalidSource();
    }

    if (!source.backups?.enabled || !source.backups?.available) {
        return { region: source.region, points: [] as BackupChoice[] };
    }

    // User-supplied backup IDs are matched against this VM's current list.
    // In-progress snapshots, maintenance and incomplete disk data are excluded.
    const listed = await LinodeClient.get<BackupList>(`/linode/instances/${id}/backups`);
    const backups = [...(listed.automatic ?? [])];
    if (listed.snapshot?.current) backups.push(listed.snapshot.current);
    const points = backups.map(b => eligibleChoice(b, source))
        .filter((choice): choice is BackupChoice => choice !== null)
        .sort((a, b) => Date.parse(b.created) - Date.parse(a.created));
    return { region: source.region, points };
}

export async function verifyBackupDeployment(
    db: SupabaseClient,
    owner: string,
    selection: { server_id: number; backup_id: number },
    region: string,
    type: string,
): Promise<void> {
    const source = await ownedRestorePoints(db, owner, selection.server_id);
    const point = source.points.find(p => p.id === selection.backup_id);
    if (!point || source.region !== region) invalidSource();

    // Verify exact MB rather than comparing to the display-rounded plan size.
    const plan = await LinodeClient.get<{ id: string; disk: number; memory: number; vcpus: number }>(
        `/linode/types/${encodeURIComponent(type)}`
    );
    if (plan.id !== type || !positive(plan.disk) || !positive(plan.memory) || !positive(plan.vcpus) ||
        plan.disk < point.minimumDiskMB || plan.memory < point.minimumMemoryMB || plan.vcpus < point.minimumCPUs) {
        throw new BackupSourceError("Choose a plan at least as large as the source server and its backed-up disks.");
    }
}

export function backupSourceFailure(error: unknown): Response {
    const failure = error instanceof BackupSourceError ? error :
        new BackupSourceError("Unable to verify the backup right now. Please retry.", 503);
    return Response.json({ ok: false, error: failure.message }, { status: failure.status });
}
