import { requireAdmin } from "@/lib/supabase/auth";
import { createServiceClient } from "@/lib/supabase/server";
import { instanceView, privateHeaders, type RateRow } from "../catalog";

export const dynamic = "force-dynamic";
const PAGE = 25;

export async function GET(request: Request) {
  const admin = await requireAdmin();
  if (!admin.ok) return Response.json({ ok: false, error: "Forbidden" }, { status: 403 });
  const query = new URL(request.url).searchParams;
  const page = Number(query.get("page") ?? "1");
  const region = query.get("region") || "";
  const type = query.get("type") || "";
  const search = (query.get("search") ?? "").trim();
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(page * PAGE) ||
      ![region, type].every(value => /^[a-z0-9_-]{0,80}$/i.test(value)) ||
      !/^[a-z0-9@.+_ -]{0,128}$/i.test(search)) {
    return Response.json({ ok: false, error: "Invalid inventory filter." }, { status: 400 });
  }

  try {
    const db = await createServiceClient();
    let rows = db.from("servers").select(
      "id,name,owner_email,owner_id,linode_id,location,plan_slug,status,hourly_cost,backups_enabled:details->linode->backups_enabled",
      { count: "exact" },
    ).eq("provider","linode").is("billing_end",null);
    if (region) rows = rows.eq("location",region);
    if (type) rows = rows.in("plan_slug",[type, `linode:${type}`]);
    if (search) {
      const value = search.replaceAll("_","\\_");
      const clauses = [`name.ilike.%${value}%`, `owner_email.ilike.%${value}%`];
      if (/^\d+$/.test(search) && Number.isSafeInteger(Number(search))) {
        clauses.push(`id.eq.${Number(search)}`, `linode_id.eq.${Number(search)}`);
      }
      rows = rows.or(clauses.join(","));
    }
    const { data, count, error } = await rows.order("created_at", { ascending:false }).order("id")
      .range((page - 1) * PAGE, page * PAGE - 1);
    if (error || !data || count == null) throw new Error("Incomplete inventory");
    const ids = [...new Set(data.map(r => String(r.plan_slug || "").replace(/^linode:/, "")).filter(Boolean))];
    const catalog = ids.length ? await db.from("linode_types")
      .select("id,hourly_usd,backups_hourly_usd,region_prices,synced_at").in("id", ids) : { data: [], error: null };
    if (catalog.error || !catalog.data) throw new Error("Incomplete rates");
    const rates = new Map<string, RateRow>(catalog.data.map(p => [p.id, p]));
    const instances = data.map(row => instanceView(row, rates));
    return Response.json({ ok: true, instances, total: count, page, page_size: PAGE }, { headers: privateHeaders });
  } catch {
    return Response.json({ ok: false, error: "Could not verify the instance inventory and regional rates." },
      { status: 503, headers: privateHeaders });
  }
}
