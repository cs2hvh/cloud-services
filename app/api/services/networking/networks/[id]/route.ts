import { privateNetworkRoute } from "@/lib/services/networking/networks/auth";

export const dynamic = "force-dynamic";

async function handle(request: Request, ctx: { params: Promise<{ id: string }> }) {
  return privateNetworkRoute(request, (await ctx.params).id);
}

export { handle as GET, handle as POST };
