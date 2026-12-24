import { NextResponse } from "next/server";
import { UUID, countsForPage, resourceCount, emailOwner } from "./directory";
import { requireAdmin } from "@/lib/supabase/auth";
import { createServiceClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

// PATCH: update roles or suspend status. Inlined from the main app during
// de-coupling; the self-demotion guard is the part that must not be lost.
export async function PATCH(request: Request) {
  const admin = await requireAdmin();
  if (!admin.ok || !admin.userId) {
    return NextResponse.json(
      { error: "Unauthorized - Admin access required" },
      { status: 403 },
    );
  }

  try {
    const body = await request.json();
    const { userId, roles, suspend } = body as {
      userId?: string;
      roles?: string[];
      suspend?: boolean;
    };

    if (typeof userId !== "string" || !UUID.test(userId)) {
      return NextResponse.json({ error: "User ID is required" }, { status: 400 });
    }
    if ((suspend !== undefined && typeof suspend !== "boolean") ||
        (roles !== undefined && (!Array.isArray(roles) || !roles.length ||
          roles.some(role => typeof role !== "string"))) ||
        (roles === undefined && suspend === undefined)) {
      return NextResponse.json({ error: "Choose a role or account status." }, { status: 400 });
    }
    if (userId.toLowerCase() === admin.userId.toLowerCase() && suspend === true) {
      return NextResponse.json({ error: "Cannot suspend your own account." }, { status: 400 });
    }
    // Prevent self-demotion
    if (userId.toLowerCase() === admin.userId.toLowerCase() && roles && !roles.includes("admin")) {
      return NextResponse.json(
        { error: "Cannot remove your own admin role" },
        { status: 400 },
      );
    }

    const supabase = await createServiceClient();
    const updates: { roles?: string[]; suspend?: boolean } = {};
    if (roles !== undefined) updates.roles = roles;
    if (suspend !== undefined) updates.suspend = suspend;

    const { data, error } = await supabase
      .from("user_profiles")
      .update(updates)
      .eq("id", userId)
      .select("id, username, display_name, avatar, roles, suspend, created_at")
      .single();

    if (error) {
      console.error("[Admin Users] update failed:", error.message);
      return NextResponse.json({ error: "Failed to update user" }, { status: 500 });
    }

    return NextResponse.json({ message: "User updated successfully", data });
  } catch (err) {
    console.error("[Admin Users] unexpected error:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/** Exact email and ID, or a case-insensitive name fragment. */
export async function GET(request: Request) {
  const admin = await requireAdmin();
  if (!admin.ok) return NextResponse.json({ error: "Admin access required" }, { status: 403 });

  const params = new URL(request.url).searchParams;
  const page = Math.min(1_000_000, Math.max(1, parseInt(params.get("page") || "1", 10) || 1));
  const limit = Math.min(100, Math.max(1, parseInt(params.get("limit") || "25", 10) || 25));
  const search = (params.get("search") ?? "").trim().slice(0, 254);
  const role = params.get("role");
  const suspended = params.get("suspended");
  const twoFactor = params.get("two_factor");
  const sort = params.get("sort");
  const from = (page - 1) * limit;
  const reply = (data: unknown[], total: number) => NextResponse.json({
    data, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  }, { headers: { "Cache-Control": "private, no-store" } });

  try {
    const db = await createServiceClient();
    let query = db.from("user_profiles").select(
      "id, username, display_name, avatar, roles, suspend, two_factor_enabled, created_at",
      { count: "exact" },
    );

    if (UUID.test(search)) {
      query = query.eq("id", search);
    } else if (/^[^\s@]+@[^\s@]+$/.test(search)) {
      const match = await emailOwner(db, search);
      if (!match) return reply([], 0);
      query = query.eq("id", match);
    } else if (search) {
      const name = search.replace(/[^\p{L}\p{M}\p{N}._' -]/gu, " ").trim().replaceAll("_", "\\_");
      if (!name) return reply([], 0);
      query = query.or(`username.ilike.%${name}%,display_name.ilike.%${name}%`);
    }
    if (role === "admin" || role === "member") query = query.contains("roles", [role]);
    if (suspended === "true" || suspended === "false") query = query.eq("suspend", suspended === "true");
    if (twoFactor === "true" || twoFactor === "false") query = query.eq("two_factor_enabled", twoFactor === "true");
    const { data, error, count } = await query
      .order(sort === "name" ? "display_name" : "created_at", { ascending: sort === "name" || sort === "oldest" })
      .order("id").range(from, from + limit - 1);

    if (error || !data || count == null) return NextResponse.json({ error: "Unable to load user profiles." }, { status: 503 });
    const ids = data.map(profile => profile.id);
    const [emails, vms, games, clusters] = await Promise.all([
      Promise.all(ids.map(async id => {
        try {
          const { data, error } = await db.auth.admin.getUserById(id);
          return error ? null : data.user?.email ?? null;
        } catch { return null; }
      })),
      countsForPage(db, "servers", ids),
      countsForPage(db, "game_servers", ids),
      countsForPage(db, "clusters", ids),
    ]);
    return reply(data.map((profile, i) => ({
      ...profile, email: emails[i], self: profile.id === admin.userId,
      stats: { servers: resourceCount(vms, profile.id), gameServers: resourceCount(games, profile.id),
        clusters: resourceCount(clusters, profile.id) },
    })), count);
  } catch {
    return NextResponse.json({ error: "Unable to load the user directory. Retry shortly." }, { status: 503 });
  }
}
