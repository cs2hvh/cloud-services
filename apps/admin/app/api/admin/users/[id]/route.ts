import { NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { auditCustomerRead, requireCustomerDataAccess } from "@admin/lib/customer-data";
import { UUID } from "../directory";
import { ownedVms } from "../owned-vms";

export const dynamic = "force-dynamic";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireCustomerDataAccess();
  if (!admin.ok) return NextResponse.json({ error: "Admin access required" }, { status: 403 });
  const { id } = await params;
  if (!UUID.test(id)) return NextResponse.json({ error: "Invalid account ID" }, { status: 400 });
  try {
    const db = await createServiceClient();
    const { data: profile, error } = await db.from("user_profiles")
      .select("id, username, display_name, avatar, roles, suspend, two_factor_enabled, created_at")
      .eq("id", id).maybeSingle();
    if (error) throw new Error("Profile unavailable");
    if (!profile) return NextResponse.json({ error: "User not found" }, { status: 404 });

    const [auth, fleet, games, clusters, projects, apps] = await Promise.all([
      db.auth.admin.getUserById(id).catch(() => null),
      ownedVms(db, id),
      db.from("game_servers").select("id,name,game_type,status,created_at", { count: "exact" })
        .eq("user_id", id).order("created_at", { ascending: false }).limit(50),
      db.from("clusters").select("id,clusterId:cluster_id,clusterName:cluster_name,status,k8sVersion:k8s_version,created_at", { count: "exact" })
        .eq("owner_id", id).order("created_at", { ascending: false }).limit(50),
      db.from("projects").select("id,name,created_at,is_default:default_project", { count: "exact" })
        .eq("owner", id).order("created_at", { ascending: false }).limit(50),
      db.from("platform_apps").select("id,name,status,created_at", { count: "exact" })
        .eq("user_id", id).order("created_at", { ascending: false }).limit(50),
    ]);
    await auditCustomerRead({
      admin, serviceType: "billing", subjectId: id, subjectName: profile.username || id,
      viewed: "User resource summary and VM rates",
    });
    return NextResponse.json({
      profile: { ...profile, email: auth?.data.user?.email ?? null },
      resources: {
        servers: fleet?.machines ?? null, gameServers: games.data, clusters: clusters.data,
        projects: projects.data, apps: apps.data,
      },
      stats: {
        totalServers: fleet?.count ?? null, totalGameServers: games.count, totalClusters: clusters.count,
        totalProjects: projects.count, totalApps: apps.count,
      },
    }, { headers: { "Cache-Control": "private, no-store" } });
  } catch {
    return NextResponse.json({ error: "Unable to load this account." }, { status: 503 });
  }
}
