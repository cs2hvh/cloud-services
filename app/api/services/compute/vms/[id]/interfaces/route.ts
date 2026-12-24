import { createClient, createWorkerClient } from "@/lib/supabase/server";
import { limitByUser } from "@/lib/cooldown/userbased";
import { readInterfaces } from "@/lib/services/compute/providers/linode/interfaces";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const id = Number((await ctx.params).id);
  if (!Number.isSafeInteger(id) || id < 1) return Response.json({ ok: false }, { status: 400 });
  const client = await createClient();
  const { data: { user }, error: authError } = await client.auth.getUser();
  if (authError || !user) return Response.json({ ok: false }, { status: 401 });
  const limit = await limitByUser(user.id, { prefix: "rl:vm-interfaces", limit: 15, windowMs: 60_000 });
  if (!limit.allowed) return Response.json({ ok: false }, { status: 429 });

  const db = await createWorkerClient();
  const { data: server, error } = await db.from("servers").select("provider,linode_id,created_at")
    .eq("id", id).eq("owner_id", user.id).maybeSingle();
  if (error) return Response.json({ ok: false }, { status: 500 });
  if (!server) return Response.json({ ok: false }, { status: 404 });
  const instance = Number(server.linode_id);
  if (server.provider !== "linode" || !Number.isSafeInteger(instance) || instance < 1) {
    return Response.json({ ok: false }, { status: 422 });
  }

  try {
    const data = await readInterfaces(instance, user.id, server.created_at);
    return Response.json({ ok: true, data }, { headers: { "Cache-Control": "private, no-store" } });
  } catch {
    return Response.json({ ok: false }, { status: 502 });
  }
}
