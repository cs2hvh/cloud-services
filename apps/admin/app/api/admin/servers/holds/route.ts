import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/supabase/auth";
import { createServiceClient } from "@/lib/supabase/server";
import { headers } from "../inventory";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 10;
const OVERDUE_MS = 75 * 60_000;
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;

// Read-only projection of the hold journal. Never expose the idempotency
// hash, hold UUID, wallet contents, or payment identifiers to the browser.
export async function GET(request: Request) {
  const admin = await requireAdmin();
  if (!admin.ok) return NextResponse.json({ error: "Forbidden" }, { status: 403, headers });

  const params = new URL(request.url).searchParams;
  const owner = params.get("owner");
  const page = Number(params.get("page") ?? "1");
  if ((owner !== null && !uuid.test(owner)) || !Number.isSafeInteger(page) || page < 1 || page > 1000000) {
    return NextResponse.json({ error: "Invalid hold filters." }, { status: 400, headers });
  }
  const from = (page - 1) * PAGE_SIZE;
  const now = Date.now();
  const cutoff = new Date(now - OVERDUE_MS).toISOString();
  try {
    const db = await createServiceClient();
    let query = db.from("compute_provision_holds")
      .select("owner_id,label,amount,state,created_at,released_at", { count: "exact" })
      .or(`state.eq.review,and(state.eq.held,created_at.lt.${cutoff})`);
    if (owner) query = query.eq("owner_id", owner);
    // Held first, then released reviews. Oldest first inside each state.
    const { data, count, error } = await query.order("state").order("created_at").order("id")
      .range(from, from + PAGE_SIZE - 1);
    if (error?.code === "42P01" || error?.code === "PGRST205") {
      return NextResponse.json({ available: false, reason: "not_installed" }, { headers });
    }
    if (error || !data || count == null) throw new Error("Hold journal unavailable");
    const rows = data.map(row => {
      const created = Date.parse(row.created_at);
      const amount = Number(row.amount);
      const held = row.state === "held" && row.released_at === null && created < now - OVERDUE_MS;
      const released = row.state === "review" && Number.isFinite(Date.parse(row.released_at));
      if ((!held && !released) || !Number.isFinite(created) || !Number.isFinite(amount) || amount <= 0 ||
        !uuid.test(row.owner_id) || (owner && owner.toLowerCase() !== row.owner_id.toLowerCase())) {
        throw new Error("Inconsistent hold journal");
      }
      return {
        owner_id: row.owner_id, label: row.label, amount,
        state: held ? "held" : "review", released_at: row.released_at,
        age_minutes: Math.max(0, Math.floor((now - created) / 60000)),
      };
    });
    return NextResponse.json({
      available: true, data: rows, asOf: new Date(now).toISOString(),
      pagination: { page, limit: PAGE_SIZE, total: count, totalPages: Math.ceil(count / PAGE_SIZE) },
    }, { headers });
  } catch {
    return NextResponse.json({ error: "Provisioning hold status unavailable." }, { status: 503, headers });
  }
}
