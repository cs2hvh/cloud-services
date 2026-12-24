import { createClient } from "@/lib/supabase/server";
import { limitByUser } from "@/lib/cooldown/userbased";
import { manageNetworks } from "@/lib/services/compute/providers/linode/network-handler";

export const dynamic = "force-dynamic";

async function handle(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const client = await createClient();
  const { data: { user }, error } = await client.auth.getUser();
  if (error || !user) return Response.json({ message: "Sign in again to continue." }, { status: 401 });
  const rate = await limitByUser(user.id, { prefix: "rl:vm-net-resources:" + req.method,
    limit: req.method === "GET" ? 20 : 8, windowMs: 60_000 });
  if (!rate.allowed) return Response.json({ message: "Wait before trying again." }, { status: 429 });
  return manageNetworks(req, Number((await ctx.params).id), user.id);
}
export { handle as GET, handle as POST };
