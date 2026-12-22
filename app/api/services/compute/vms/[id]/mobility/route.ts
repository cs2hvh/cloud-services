import { createClient } from "@/lib/supabase/server";
import { limitByUser } from "@/lib/cooldown/userbased";
import { mobilityHandler } from "@/lib/services/compute/providers/linode/mobility-handler";

async function handle(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { data: { user }, error } = await (await createClient()).auth.getUser();
  if (error || !user) return Response.json({ message: "Sign in to continue." }, { status: 401 });
  const rate = await limitByUser(user.id, {
    prefix: "rl:vm-mobility:" + req.method, windowMs: 60_000, limit: req.method === "GET" ? 20 : 4,
  });
  if (!rate.allowed) return Response.json({ message: "Please wait before trying again." }, { status: 429 });
  return mobilityHandler(req, user.id, Number((await ctx.params).id));
}

export { handle as GET, handle as POST };
