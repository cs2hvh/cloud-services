import { customerFirewall } from '@/lib/services/networking/firewalls/customer';

export const dynamic = 'force-dynamic';

async function handle(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return customerFirewall(req, (await ctx.params).id);
}
export { handle as GET, handle as POST };
