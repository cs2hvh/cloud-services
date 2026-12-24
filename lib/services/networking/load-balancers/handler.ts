import { createClient, createWorkerClient } from "@/lib/supabase/server";
import { limitByUser } from "@/lib/cooldown/userbased";
import { VmLockError } from "@/lib/services/compute/mutation-lock";
import { createLoadBalancer, key, loadBalancerCommand } from "./schema";
import { LBError } from "./model";
import { create, change } from "./mutations";
import { inventory, load, detail } from "./inventory";
import { metrics } from "./provider";

const headers = { "Cache-Control": "private, no-store" };
function fail(status: number, error: string) {
  return Response.json({ ok: false, error }, { status, headers });
}
function reply(data: unknown, status = 200) {
  return Response.json({ ok: true, data }, { status, headers });
}

export async function handle(request: Request, uuid?: string) {
  try {
    const auth = await createClient();
    const { data: { user }, error } = await auth.auth.getUser();
    if (error || !user) return fail(401, "Sign in to manage load balancers.");
    const write = request.method === "POST";
    const limit = await limitByUser(user.id, {
      prefix: write ? "rl:lb:write" : "rl:lb:read", limit: write ? 12 : 60, windowMs: 60_000,
    });
    if (!limit.allowed) return fail(429, "Too many requests. Please wait before retrying.");
    return handleForOwner(request, user.id, uuid);
  } catch {
    return fail(503, "Unable to verify your session. Refresh and try again.");
  }
}

// Call only after authentication and rate limiting. Owner comes from the
// validated session or API credential, never from the request body.
export async function handleForOwner(request: Request, owner: string, uuid?: string): Promise<Response> {
  try {
    if (!key.safeParse(owner).success) return fail(401, "Invalid account.");
    const write = request.method === "POST";
    if (!write && request.method !== "GET") return fail(405, "Unsupported method.");
    if (uuid !== undefined && !key.safeParse(uuid).success) return fail(400, "Invalid load balancer ID.");
    const ctx = { owner, db: await createWorkerClient() };
    if (!write) {
      if (!uuid) return reply(await inventory(ctx));
      const row = await load(ctx, uuid);
      const view = new URL(request.url).searchParams.get("view");
      if (view === "metrics") {
        if (row.state !== "active") return fail(409, "Metrics require an active load balancer.");
        return reply(await metrics(row));
      }
      if (view !== null) return fail(400, "Unknown load balancer view.");
      return reply(await detail(ctx, row));
    }
    if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      return fail(415, "Send a JSON request.");
    }
    const body = await request.json().catch(() => null);
    if (!uuid) {
      const result = createLoadBalancer.safeParse(body);
      if (!result.success) return fail(400, "Check the label, region, throttle and funding confirmation.");
      return reply(await create(ctx, result.data), 201);
    }
    const result = loadBalancerCommand.safeParse(body);
    if (!result.success) return fail(400, "Check the action, settings and confirmation.");
    return reply(await change(ctx, uuid, result.data));
  } catch (e) {
    // Never log request bodies, validation issues or transport error objects:
    // a listener request may contain a certificate and private key.
    if (e instanceof LBError || e instanceof VmLockError) return fail(e.status, e.message);
    return fail(503, "Could not verify load balancer data. Refresh to check its current state.");
  }
}
