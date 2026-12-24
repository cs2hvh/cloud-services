import type { NextRequest } from "next/server";
import { requireAdmin } from "@/lib/supabase/auth";
import { createServiceClient } from "@/lib/supabase/server";
import { invalidateLinodeCatalogCache } from "@/lib/pricing/linode-catalog";
import { AuditLogService } from "@/lib/audit";
import { privateHeaders, readCatalog, unavailable } from "../catalog";

export const dynamic = "force-dynamic";

export async function GET() {
  const admin = await requireAdmin();
  if (!admin.ok) return Response.json({ ok: false, error: "Forbidden" }, { status: 403 });
  try {
    const catalog = await readCatalog(await createServiceClient());
    return Response.json({ ok: true, regions: catalog.regions }, { headers: privateHeaders });
  } catch {
    return unavailable();
  }
}

export async function PATCH(req: NextRequest) {
    const admin = await requireAdmin();
    if (!admin.ok) {
        return Response.json({ ok: false, error: "Forbidden" }, { status: 403 });
    }

    const body = ((await req.json().catch(() => null)) ?? {}) as { id?: unknown; is_active?: unknown };
    const id = typeof body.id === "string" ? body.id : "";
    if (!id || typeof body.is_active !== "boolean") {
        return Response.json(
            { ok: false, error: "id (string) and is_active (boolean) are required" },
            { status: 400 }
        );
    }

    const supabase = await createServiceClient();
    const { data, error } = await supabase
        .from("linode_regions")
        .update({ is_active: body.is_active })
        .eq("id", id)
        .select("id, label, is_active")
        .maybeSingle();

    if (error) {
        return Response.json({ ok: false, error: "Catalog update failed. Refresh and try again." }, { status: 500 });
    }
    if (!data) {
        return Response.json({ ok: false, error: `Region ${id} not found` }, { status: 404 });
    }

    invalidateLinodeCatalogCache();

    try {
        await AuditLogService.create({
            user_id: admin.userId || "",
            user_email: admin.email,
            user_role: "admin",
            action: "update",
            service_type: "compute",
            service_id: id,
            service_name: `Linode region ${(data.label as string) ?? id}`,
            metadata: { operation: "admin.linode.region.update", id, is_active: body.is_active },
            user_agent: req.headers.get("user-agent") || undefined,
        });
    } catch {
        // audit must never fail the mutation
    }

    return Response.json({ ok: true, region: data });
}
