import type { NextRequest } from "next/server";
import { requireAdmin } from "@/lib/supabase/auth";
import { createServiceClient } from "@/lib/supabase/server";
import { invalidateLinodeCatalogCache } from "@/lib/pricing/linode-catalog";
import { AuditLogService } from "@/lib/audit";
import { privateHeaders, readCatalog, readTypeCoverage, unavailable } from "../catalog";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const admin = await requireAdmin();
  if (!admin.ok) return Response.json({ ok: false, error: "Forbidden" }, { status: 403 });
  try {
    const query = new URL(request.url).searchParams;
    const region = query.get("region") || null;
    const type = query.get("type_id");
    const db = await createServiceClient();
    if (type !== null) {
      if (region || !/^[a-z0-9_-]{1,80}$/i.test(type)) {
        return Response.json({ ok: false, error: "Select one type for regional comparison." }, { status: 400 });
      }
      const coverage = await readTypeCoverage(db, type);
      if (!coverage) return Response.json({ ok: false, error: "Type not found." }, { status: 404 });
      return Response.json({ ok: true, coverage }, { headers: privateHeaders });
    }
    const catalog = await readCatalog(db);
    if (region && !catalog.choices.some(item => item.id === region)) {
      return Response.json({ ok: false, error: "Unknown compute region." }, { status: 400 });
    }
    return Response.json({ ok: true, plans: catalog.plans(region), regions: catalog.choices, region },
      { headers: privateHeaders });
  } catch {
    return unavailable();
  }
}

interface PlanPatchBody {
    type_id?: unknown;
    markup_pct?: unknown;
    floor_per_hour_usd?: unknown;
    is_active?: unknown;
    type_is_active?: unknown;
}

export async function PATCH(req: NextRequest) {
    const admin = await requireAdmin();
    if (!admin.ok) {
        return Response.json({ ok: false, error: "Forbidden" }, { status: 403 });
    }

    const body = ((await req.json().catch(() => null)) ?? {}) as PlanPatchBody;
    const typeId = typeof body.type_id === "string" ? body.type_id : "";
    if (!typeId) {
        return Response.json({ ok: false, error: "type_id is required" }, { status: 400 });
    }

    const pricingUpdates: Record<string, unknown> = {};
    if (body.markup_pct !== undefined) {
        const markup = typeof body.markup_pct === "number" ? body.markup_pct : NaN;
        if (!Number.isFinite(markup) || markup < 1) {
            return Response.json(
                { ok: false, error: "markup_pct must be ≥ 1.000 (e.g. 1.25 = 25% markup)" },
                { status: 400 }
            );
        }
        pricingUpdates.markup_pct = markup;
    }
    if (body.floor_per_hour_usd !== undefined) {
        const floor = typeof body.floor_per_hour_usd === "number" ? body.floor_per_hour_usd : NaN;
        if (!Number.isFinite(floor) || floor < 0) {
            return Response.json(
                { ok: false, error: "floor_per_hour_usd must be ≥ 0" },
                { status: 400 }
            );
        }
        pricingUpdates.floor_per_hour_usd = floor;
    }
    if (body.is_active !== undefined) {
        if (typeof body.is_active !== "boolean") {
            return Response.json({ ok: false, error: "is_active must be a boolean" }, { status: 400 });
        }
        pricingUpdates.is_active = body.is_active;
    }
    const hasTypeActive = body.type_is_active !== undefined;
    if (hasTypeActive && typeof body.type_is_active !== "boolean") {
        return Response.json({ ok: false, error: "type_is_active must be a boolean" }, { status: 400 });
    }

    if (Object.keys(pricingUpdates).length === 0 && !hasTypeActive) {
        return Response.json({ ok: false, error: "No changes provided" }, { status: 400 });
    }

    const supabase = await createServiceClient();

    // Anchor on the type row: 404 unknown ids instead of seeding orphan pricing.
    const { data: typeRow, error: typeError } = await supabase
        .from("linode_types")
        .select("id, label")
        .eq("id", typeId)
        .maybeSingle();
    if (typeError) {
        return Response.json({ ok: false, error: "Catalog update failed. Refresh and try again." }, { status: 500 });
    }
    if (!typeRow) {
        return Response.json({ ok: false, error: `Type ${typeId} not found` }, { status: 404 });
    }

    if (Object.keys(pricingUpdates).length > 0) {
        // Upsert: sync auto-seeds pricing rows, but survive a missing one.
        const { error } = await supabase
            .from("linode_pricing")
            .upsert(
                { type_id: typeId, ...pricingUpdates, updated_by: admin.userId ?? null },
                { onConflict: "type_id" }
            );
        if (error) {
            return Response.json({ ok: false, error: "Catalog update failed. Refresh and try again." }, { status: 500 });
        }
    }

    if (hasTypeActive) {
        const { error } = await supabase
            .from("linode_types")
            .update({ is_active: body.type_is_active === true })
            .eq("id", typeId);
        if (error) {
            return Response.json({ ok: false, error: "Catalog update failed. Refresh and try again." }, { status: 500 });
        }
    }

    invalidateLinodeCatalogCache();

    try {
        await AuditLogService.create({
            user_id: admin.userId || "",
            user_email: admin.email,
            user_role: "admin",
            action: "update",
            service_type: "compute",
            service_id: typeId,
            service_name: `Linode plan ${(typeRow.label as string) ?? typeId}`,
            metadata: {
                operation: "admin.linode.plan.update",
                type_id: typeId,
                ...pricingUpdates,
                ...(hasTypeActive ? { type_is_active: body.type_is_active === true } : {}),
            },
            user_agent: req.headers.get("user-agent") || undefined,
        });
    } catch {
        // audit must never fail the mutation
    }

    return Response.json({ ok: true });
}
