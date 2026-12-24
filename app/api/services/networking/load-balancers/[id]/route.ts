import { handle } from "@/lib/services/networking/load-balancers/handler";

export const dynamic = "force-dynamic";
type Context = { params: Promise<{ id: string }> };
export async function GET(request: Request, ctx: Context) { return handle(request, (await ctx.params).id); }
export async function POST(request: Request, ctx: Context) { return handle(request, (await ctx.params).id); }
