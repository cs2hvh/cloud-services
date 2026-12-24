import { createClient, createWorkerClient } from "@/lib/supabase/server";
import { limitByUser } from "@/lib/cooldown/userbased";
import { readInstanceNetwork } from "@/lib/services/compute/providers/linode/network";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const id = Number((await ctx.params).id);
  if (!Number.isSafeInteger(id) || id < 1) return Response.json({ ok: false }, { status: 400 });
  const client = await createClient();
  const { data: { user }, error: authError } = await client.auth.getUser();
  if (authError || !user) return Response.json({ ok: false }, { status: 401 });
  const limit = await limitByUser(user.id, { prefix: "rl:vm-network", limit: 30, windowMs: 60_000 });
  if (!limit.allowed) return Response.json({ ok: false }, { status: 429 });

  const db = await createWorkerClient();
  const { data: server, error } = await db.from("servers").select("provider, linode_id")
    .eq("id", id).eq("owner_id", user.id).maybeSingle();
  if (error) return Response.json({ ok: false }, { status: 500 });
  if (!server) return Response.json({ ok: false }, { status: 404 });
  if (server.provider !== "linode" || !server.linode_id) {
    return Response.json({ ok: false }, { status: 422 });
  }

  const data = await readInstanceNetwork(server.linode_id);
  if (data.addresses === null && data.transfer_used_bytes === null) {
    return Response.json({ ok: false }, { status: 502 });
  }
  return Response.json({ ok: true, data }, { headers: { "Cache-Control": "private, no-store" } });
}
