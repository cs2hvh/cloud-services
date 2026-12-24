// The shared sync writes compute and backup prices from one provider snapshot.
// Keep the provider and cron credentials server-side.

import { NextRequest } from "next/server";

import { requireAdmin } from "@/lib/supabase/auth";
import { syncLinodeCatalog } from "@/lib/services/linode/catalog-sync";
import { AuditLogService } from "@/lib/audit";

export const dynamic = "force-dynamic";

const LOCK_TTL_SECONDS = 120;
const LOCK_KEY = "lock:linode-catalog-sync";

export async function POST(req: NextRequest) {
    const admin = await requireAdmin();
    if (!admin.ok) {
        return Response.json({ ok: false, error: "Forbidden" }, { status: 403 });
    }

    const { redis } = await import("@/lib/redis");
    const lockToken = `sync-${Date.now()}`;
    const locked = await redis.set(LOCK_KEY, lockToken, {
        nx: true,
        ex: LOCK_TTL_SECONDS,
    });
    if (!locked) {
        return Response.json(
            { ok: true, skipped: true, reason: "sync already in progress" },
            { status: 200 }
        );
    }

    try {
        const report = await syncLinodeCatalog();

        // Best-effort audit trail — a sync mutates the sellable catalog.
        try {
            await AuditLogService.create({
                user_id: admin.userId || "",
                user_email: admin.email,
                user_role: "admin",
                action: "update",
                service_type: "compute",
                service_id: "linode-catalog",
                service_name: "Linode catalog",
                metadata: { operation: "admin.linode.sync", ...report },
                user_agent: req.headers.get("user-agent") || undefined,
            });
        } catch {
            // audit must never fail the sync
        }

        return Response.json({ ok: true, summary: report });
    } catch {
        return Response.json({ ok: false, error: "Catalog sync failed. Check provider access and refresh the catalog." }, { status: 503 });
    } finally {
        try {
            await redis.eval(
                "if redis.call('get',KEYS[1])==ARGV[1] then return redis.call('del',KEYS[1]) else return 0 end",
                [LOCK_KEY], [lockToken],
            );
        } catch {
            // ignore
        }
    }
}
