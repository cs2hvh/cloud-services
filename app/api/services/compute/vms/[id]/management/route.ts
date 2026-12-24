import { createClient } from "@/lib/supabase/server";
import { limitByUser } from "@/lib/cooldown/userbased";
import { manageVM } from "@/lib/services/compute/providers/linode/management-handler";

async function handle(req: Request, ctx: { params: Promise<{id: string}> }) {
  const { data: { user }, error } = await (await createClient()).auth.getUser();
  if (error || !user) return Response.json({ message: "Sign in again to continue." }, { status: 401 });
  const rl = await limitByUser(user.id, {
    prefix: "rl:vm-management:" + req.method, limit: req.method === "GET" ? 60 : 12, windowMs: 60_000,
  });
  if (!rl.allowed) return Response.json({ message: "Please wait before trying again." }, { status: 429 });
  return manageVM(req, user.id, Number((await ctx.params).id));
}
export { handle as GET, handle as PATCH };
