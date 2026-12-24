import { createClient, createWorkerClient } from "@/lib/supabase/server";
import { limitByUser } from "@/lib/cooldown/userbased";
import { metricsHistory } from "@/lib/services/compute/providers/linode/metrics-history";

export const dynamic = "force-dynamic";

function fail(status: number, error: string) {
  return Response.json({ ok: false, error }, { status });
}

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const raw = (await ctx.params).id;
  const id = Number(raw);
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(id)) return fail(400, "Invalid server ID.");
  const client = await createClient();
  const { data: { user }, error: authError } = await client.auth.getUser();
  if (authError || !user) return fail(401, "Sign in to view metrics.");
  const limit = await limitByUser(user.id, { prefix: "rl:vm-metrics-history", limit: 15, windowMs: 60_000 });
  if (!limit.allowed) return fail(429, "Too many requests. Wait before refreshing the charts.");
  const db = await createWorkerClient();
  const { data: server, error } = await db.from("servers").select("provider, linode_id, created_at, owner_id")
    .eq("id", id).eq("owner_id", user.id).maybeSingle();
  if (error) return fail(500, "Unable to load the server.");
  if (!server || server.owner_id !== user.id) return fail(404, "Server not found.");

  const result = await metricsHistory(server, new URL(req.url).searchParams);
  if (!result.ok) return fail(result.status, result.message);
  return Response.json({ ok: true, data: result.data }, { headers: { "Cache-Control": "private, no-store" } });
}
