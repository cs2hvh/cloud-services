import { createClient, createWorkerClient } from "@/lib/supabase/server";
import { limitByUser } from "@/lib/cooldown/userbased";
import { storageRequest } from "@/lib/services/compute/providers/linode/storage-service";

export const dynamic = "force-dynamic";
type Context = { params: Promise<{ id: string }> };

function failure(status: number, error: string) {
  return Response.json({ ok: false, error }, { status });
}

async function handle(ctx: Context, change?: Request, query?: URLSearchParams) {
  const raw = (await ctx.params).id;
  const id = Number(raw);
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(id)) return failure(400, "Invalid server ID.");
  const client = await createClient();
  const { data: { user }, error: authError } = await client.auth.getUser();
  if (authError || !user) return failure(401, "Sign in to manage this server.");
  const limit = await limitByUser(user.id, {
    prefix: change ? "rl:vm-storage:change" : "rl:vm-storage:read", limit: change ? 10 : 30, windowMs: 60_000,
  });
  if (!limit.allowed) return failure(429, "Too many requests. Please wait before trying again.");
  const db = await createWorkerClient();
  const { data: server, error } = await db.from("servers").select("id, owner_id, provider, linode_id, status, location")
    .eq("id", id).eq("owner_id", user.id).maybeSingle();
  if (error) return failure(500, "Unable to load the server.");
  if (!server) return failure(404, "Server not found.");

  const result = await storageRequest(server, id, user.id, change, query);
  if (!result.ok) return failure(result.status, result.message);
  return Response.json({ ok: true, data: result.data }, {
    status: result.status, headers: { "Cache-Control": "private, no-store" },
  });
}

export function GET(req: Request, ctx: Context) {
  return handle(ctx, undefined, new URL(req.url).searchParams);
}

export function POST(req: Request, ctx: Context) {
  return handle(ctx, req);
}
