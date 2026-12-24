import type { NextRequest } from "next/server";
import { requireAdmin } from "@/lib/supabase/auth";
import { createServiceClient } from "@/lib/supabase/server";
import { invalidateLinodeCatalogCache } from "@/lib/pricing/linode-catalog";
import { AuditLogService } from "@/lib/audit";
import { privateHeaders, pages, unavailable } from "../catalog";

export const dynamic = "force-dynamic";

export async function GET() {
  const admin = await requireAdmin();
  if (!admin.ok) return Response.json({ ok: false, error: "Forbidden" }, { status: 403 });
  try {
    const db = await createServiceClient();
    const images = await pages((a,b) => db.from("linode_images")
      .select("id,label,vendor,size_mb,deprecated,eol,is_active,synced_at")
      .eq("is_public", true).order("vendor").order("label").order("id").range(a,b));
    return Response.json({ ok: true, images }, { headers: privateHeaders });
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
        .from("linode_images")
        .update({ is_active: body.is_active })
        .eq("id", id)
        .eq("is_public", true)
        .select("id, label, is_active")
        .maybeSingle();

    if (error) {
        return Response.json({ ok: false, error: "Catalog update failed. Refresh and try again." }, { status: 500 });
    }
    if (!data) {
        return Response.json({ ok: false, error: `Image ${id} not found` }, { status: 404 });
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
            service_name: `Linode image ${(data.label as string) ?? id}`,
            metadata: { operation: "admin.linode.image.update", id, is_active: body.is_active },
            user_agent: req.headers.get("user-agent") || undefined,
        });
    } catch {
        // audit must never fail the mutation
    }

    return Response.json({ ok: true, image: data });
}
