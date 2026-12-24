import { createClient } from '@/lib/supabase/server';
import { limitByUser } from '@/lib/cooldown/userbased';
import { firewallInventory, manageFirewall } from './service';

export async function customerFirewall(req: Request, selection?: string) {
  const client = await createClient();
  const { data: { user }, error } = await client.auth.getUser();
  if (error || !user) return Response.json({ message: 'Sign in again to continue.' }, { status: 401 });
  const rate = await limitByUser(user.id, { prefix: 'rl:vm-net-resources:' + req.method,
    limit: req.method === 'GET' ? 20 : 8, windowMs: 60_000 });
  if (!rate.allowed) return Response.json({ message: 'Wait before trying again.' }, { status: 429 });
  if (selection === undefined) return firewallInventory(user.id);
  return manageFirewall(req, /^[1-9]\d*$/.test(selection) ? Number(selection) : NaN, user.id);
}
