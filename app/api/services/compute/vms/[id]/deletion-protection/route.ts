import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createClient, createWorkerClient } from "@/lib/supabase/server";
import { limitByUser } from "@/lib/cooldown/userbased";
import { AuditLogService } from "@/lib/audit";
import { allowNewProtection } from "@/lib/services/compute/deletion-protection";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string }> };
const fields = "customer_delete_protection,customer_delete_started_at";
const change = z.discriminatedUnion("enabled", [
  z.object({ enabled: z.literal(true) }).strict(),
  z.object({ enabled: z.literal(false), revision: z.string().uuid(), confirm: z.string().min(1) }).strict(),
]);

function fail(status: number, error: string) {
  return Response.json({ ok: false, error }, { status, headers: { "Cache-Control": "private, no-store" } });
}

async function handle(req: Request, ctx: Context) {
  const id = Number((await ctx.params).id);
  if (!Number.isSafeInteger(id) || id < 1) return fail(400, "Invalid server ID.");
  const auth = await createClient();
  const { data: { user }, error } = await auth.auth.getUser();
  if (error || !user) return fail(401, "Authentication required.");
  const rate = await limitByUser(user.id, { prefix: "rl:vm-protection", limit: 30, windowMs: 60_000 });
  if (!rate.allowed) return fail(429, "Please wait before checking protection again.");
  const db = await createWorkerClient();
  const canEnable = allowNewProtection();
  const reply = (revision: string | null, deleting: boolean) => Response.json({
    ok: true, enabled: revision !== null, revision, deleting, canEnable,
  }, { headers: { "Cache-Control": "private, no-store" } });

  try {
    if (req.method === "GET") {
      const { data, error } = await db.from("servers").select(fields)
        .eq("id", id).eq("owner_id", user.id).is("billing_end", null).maybeSingle();
      if (error) return fail(503, "Deletion protection is unavailable.");
      if (!data) return fail(404, "Server not found.");
      if (!z.string().uuid().nullable().safeParse(data.customer_delete_protection).success) {
        return fail(503, "Unable to verify protection.");
      }
      return reply(data.customer_delete_protection, !!data.customer_delete_started_at);
    }

    const parsed = change.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return fail(400, "Check the confirmation and try again.");
    const input = parsed.data;
    if (input.enabled && !canEnable) return fail(503, "New protection settings are currently unavailable.");

    const revision = input.enabled ? randomUUID() : null;
    const query = db.from("servers").update({ customer_delete_protection: revision })
      .eq("id", id).eq("owner_id", user.id)
      .is("customer_delete_started_at", null).is("billing_end", null);
    // An old dialog cannot disable protection that was subsequently re-enabled.
    const guarded = input.enabled
      ? query.is("customer_delete_protection", null)
      : query.eq("customer_delete_protection", input.revision).eq("name", input.confirm);
    const { data, error: writeError } = await guarded.select(fields).maybeSingle();
    if (writeError) return fail(503, "Could not save deletion protection.");
    if (!data || data.customer_delete_protection !== revision || data.customer_delete_started_at !== null) {
      return fail(409, "Could not confirm this change. Refresh the server and check the current setting.");
    }

    await AuditLogService.create({
      user_id: user.id, user_role: "user", action: "update", service_type: "compute",
      service_id: String(id), metadata: { operation: "compute.deletion_protection", enabled: input.enabled },
    }).catch(() => console.warn("[VM Protection] Audit write failed for server", id));
    return reply(revision, false);
  } catch {
    return fail(503, "Unable to confirm deletion protection. Refresh and check the current setting.");
  }
}

export const GET = handle;
export const PUT = handle;
