import { addressSession } from "@/lib/services/networking/addresses/session";

async function handle(request: Request, ctx: { params: Promise<{ id: string }> }) {
  return addressSession(request, (await ctx.params).id);
}
export { handle as GET, handle as POST };
