import type { NextRequest } from "next/server";
import { createClient, createWorkerClient } from "@/lib/supabase/server";
import { limitByUser } from "@/lib/cooldown/userbased";
import {
    backupSourceFailure,
    ownedBackupCandidates,
    ownedRestorePoints,
} from "@/lib/services/compute/providers/linode/backup-source";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
    const auth = await createClient();
    const { data: { user }, error } = await auth.auth.getUser();
    if (error || !user) {
        return Response.json({ ok: false, error: "Sign in to view backups." }, { status: 401 });
    }
    const limit = await limitByUser(user.id, { prefix: "rl:vm-backup-sources", limit: 30, windowMs: 60_000 });
    if (!limit.allowed) {
        return Response.json({ ok: false, error: "Too many requests. Please retry shortly." }, { status: 429 });
    }
    const requested = request.nextUrl.searchParams.get("server_id");
    if (requested !== null && (!/^\d+$/.test(requested) || !Number.isSafeInteger(Number(requested)) || Number(requested) < 1)) {
        return Response.json({ ok: false, error: "Invalid source server." }, { status: 400 });
    }
    try {
        const db = await createWorkerClient();
        const data = requested === null
            ? { servers: await ownedBackupCandidates(db, user.id) }
            : await ownedRestorePoints(db, user.id, Number(requested));
        return Response.json({ ok: true, data }, { headers: { "Cache-Control": "private, no-store" } });
    } catch (err) {
        return backupSourceFailure(err);
    }
}
