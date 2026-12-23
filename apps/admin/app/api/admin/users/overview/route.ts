import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/supabase/auth";
import { createServiceClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

const WEEKS = 12;

/** User-base aggregates: totals + weekly signups. */
export async function GET() {
  const admin = await requireAdmin();
  if (!admin.ok) {
    return NextResponse.json(
      { error: "Unauthorized - Admin access required" },
      { status: 403 },
    );
  }

  try {
    const supabase = await createServiceClient();
    const now = Date.now();
    const floor = new Date(now - 30 * 86_400_000).toISOString();
    const count = () => supabase.from("user_profiles").select("id", { count: "exact", head: true });
    const results = await Promise.all([
      count(), count().contains("roles", ["admin"]), count().eq("suspend", true),
      count().eq("two_factor_enabled", true), count().gte("created_at", floor),
    ]);
    if (results.some(result => result.error || result.count == null)) throw new Error("Incomplete account counts");
    const [users, admins, suspended, twoFactor, new30d] = results.map(result => result.count!);
    const totals = { users, admins, suspended, twoFactor, new30d };

    // Weekly signups, weeks starting Monday (UTC).
    const today = new Date();
    const monday = new Date(
      Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()),
    );
    monday.setUTCDate(monday.getUTCDate() - ((today.getUTCDay() + 6) % 7));

    const first = new Date(monday.getTime() - (WEEKS - 1) * 7 * 86_400_000);
    const rows: Array<{ created_at: string }> = [];
    for (;;) {
      const { data, count, error } = await supabase.from("user_profiles")
        .select("created_at", { count: "exact" }).gte("created_at", first.toISOString())
        .order("created_at").order("id").range(rows.length, rows.length + 499);
      if (error || !data || count == null || (!data.length && rows.length < count)) throw new Error("Signups unavailable");
      rows.push(...data);
      if (rows.length >= count) break;
    }
    const signupSeries = [];
    for (let i = WEEKS - 1; i >= 0; i--) {
      const start = new Date(monday);
      start.setUTCDate(start.getUTCDate() - i * 7);
      const end = new Date(start);
      end.setUTCDate(end.getUTCDate() + 7);
      signupSeries.push({
        week: `${start.getUTCMonth() + 1}/${start.getUTCDate()}`,
        count: rows.filter((u) => {
          const t = new Date(u.created_at).getTime();
          return t >= start.getTime() && t < end.getTime();
        }).length,
      });
    }

    return NextResponse.json({ totals, signupSeries }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (err) {
    console.error("[Admin Users] overview unexpected error:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
}
