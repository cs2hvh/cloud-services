import type { SupabaseClient } from '@supabase/supabase-js';
import { AuditLogService } from '@/lib/audit';
import { createWorkerClient } from '@/lib/supabase/server';
import { acquireVmMutation, VmLockError, type VmLease } from '@/lib/services/compute/mutation-lock';
import {
  check, context, execute, NetworkError, positive, registry, uniqueKey, type Item, type Machine,
} from '@/lib/services/compute/providers/linode/network-registry';
import { capabilities, firewallPlan, historyOf, inspect, savedPolicy, summaryOf } from './operations';
import { firewallCommand, type Command, type Detail, type MachineSummary } from './policy';

const columns = 'id,name,location,linode_id,status,ip,customer_delete_started_at';
const headers = { 'Cache-Control': 'private, no-store' };
function failed(message: string, status: number) {
  return Response.json({ message }, { status, headers });
}
function problem(err: unknown) {
  if (err instanceof NetworkError || err instanceof VmLockError) return failed(err.message, err.status);
  return failed('Firewall state could not be verified. Refresh and try again.', 503);
}
type RecordRow = { id: number; name: string; location: string; status: string; linode_id: number; ip: string; customer_delete_started_at?: string | null };
function machine(row: RecordRow, owner: string): Machine {
  check(row.location && !row.customer_delete_started_at, 'The server is being removed or lacks a confirmed location.');
  return { id: positive(row.id), name: row.name, owner, region: row.location, instance: positive(Number(row.linode_id)),
    ip: row.ip, status: row.status };
}
async function lookup(db: SupabaseClient, id: number, owner: string) {
  const { data, error } = await db.from('servers').select(columns).eq('owner_id', owner).eq('id', id)
    .eq('provider','linode').is('billing_end', null).maybeSingle();
  if (error) throw new NetworkError(503, 'Server inventory is temporarily unavailable.');
  if (!data || data.id !== id) throw new NetworkError(404, 'Server not found.');
  return machine(data, owner);
}

function summary(vm: Machine, included: boolean, row?: Item): MachineSummary {
  if (row) check(row.server_id === vm.id && row.owner_id === vm.owner && row.region === vm.region &&
    row.instance_id === vm.instance && row.kind === 'firewall', 'The firewall inventory needs operator review.');
  return { id: vm.id, name: vm.name, region: vm.region, status: vm.status, included, policy: row ? summaryOf(row) : null };
}

// This summary is a local assignment inventory. Full, independent device,
// access-grant, version and account-default checks run on each detail request.
export async function firewallInventory(owner: string) {
  try {
    const db = await createWorkerClient();
    const rows = await db.from('servers').select(columns, { count: 'exact' }).eq('owner_id', owner)
      .eq('provider', 'linode').is('billing_end', null).is('customer_delete_started_at', null).not('linode_id','is',null).order('name');
    if (rows.error || !rows.data || rows.count !== rows.data.length) throw new Error();
    const machines = (rows.data as RecordRow[]).map(row => machine(row, owner));
    if (!machines.length) return Response.json({ data: { machines: [] } }, { headers });
    const ids = machines.map(row => row.id);
    const [grants, items] = await Promise.all([
      db.from('compute_vm_network_allowances').select('server_id,config',{ count: 'exact' }).eq('owner_id', owner)
        .eq('kind','firewall').eq('included',true).in('server_id',ids),
      db.from(registry).select('id,owner_id,server_id,instance_id,region,kind,meta,state,updated_at',{ count: 'exact' })
        .eq('owner_id',owner).eq('kind','firewall').neq('state','removed').in('server_id',ids),
    ]);
    if (grants.error || !grants.data || grants.count !== grants.data.length ||
        items.error || !items.data || items.count !== items.data.length) throw new Error();
    const inventory = machines.map(vm => summary(vm,
      grants.data.some(grant => grant.server_id === vm.id && !!capabilities(grant.config).managementPort),
      (items.data as Item[]).find(row => row.server_id === vm.id)));
    return Response.json({ data: { machines: inventory } }, { headers });
  } catch (error) { return problem(error); }
}

async function detail(db: SupabaseClient, vm: Machine): Promise<Detail> {
  const ctx = await context(db, vm);
  const item = ctx.items.find(row => row.kind === 'firewall');
  const flags = capabilities(ctx.grants.firewall);
  const stopped = vm.status === 'stopped' && ctx.vm.status === 'offline';
  const machine = summary(vm, flags.managementPort != null, item);
  const data: Detail = {
    machine, capabilities: flags, stopped, policy: null, history: [], verified: false,
    target: null, blocked: null, restore: false,
  };
  if (ctx.items.some(row => row.state !== 'active')) {
    return { ...data, blocked: 'A network change is pending or requires operator review.' };
  }
  if (item && !savedPolicy(item)) return { ...data, blocked: 'This ruleset needs operator review.' };
  try {
    const target = await inspect(ctx, item);
    data.target = target.type === 'linode' ? 'VM' : 'Public interface';
  } catch (error) {
    if (item && flags.managementPort && stopped && item.meta.enabled !== false &&
        ctx.vm.interface_generation === 'legacy_config' && ctx.grants.firewall?.restore_revision === item.updated_at) {
      await inspect(ctx, item, true);
      data.restore = true;
      data.target = 'VM';
    } else if (error instanceof NetworkError) {
      return { ...data, blocked: error.message };
    } else throw error;
  }
  return { ...data, verified: true, policy: item ? savedPolicy(item) : null, history: item ? historyOf(item) : [] };
}

export async function manageFirewall(req: Request, id: number, owner: string) {
  if (!Number.isSafeInteger(id) || id < 1) return failed('Invalid server selection.', 400);
  let lock: VmLease | undefined;
  let operation: Command['action'] | undefined;
  let confirmed = false;
  let pending = false;
  try {
    const db = await createWorkerClient();
    const initial = await lookup(db, id, owner);
    if (req.method === 'GET') return Response.json({ data: await detail(db, initial) }, { headers });
    if (req.method !== 'POST') return failed('Method not allowed.', 405);
    const parsed = firewallCommand.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return failed('Check rule limits, addresses, ports and confirmation details.', 400);
    const cmd = parsed.data;
    operation = cmd.action;
    lock = cmd.action === 'reapply' ? await acquireVmMutation(id, 'network.firewall.apply', 180) : await acquireVmMutation(id, 'network');
    const server = await lookup(db, id, owner);
    check(server.instance === initial.instance && server.name === cmd.name && server.region === initial.region,
      'The server changed or its name does not match.');
    const ctx = await context(db, server);
    check(server.status === 'stopped' && ctx.vm.status === 'offline', 'Wait for a complete shutdown before changing a policy.');
    check(ctx.items.every(row => row.state === 'active'), 'An outstanding network operation requires review.');
    const key = uniqueKey();
    const plan = await firewallPlan(ctx, key, cmd);
    const previous = plan.previous;
    const stored = previous && savedPolicy(previous);
    if (cmd.action === 'update' && previous && stored &&
        JSON.stringify({ ...stored, name: cmd.policy.name }) === JSON.stringify(cmd.policy)) {
      // Display names are local. Keep the ownership label stable and avoid
      // replacing the provider rules just to change the name.
      await plan.preflight?.();
      const { data, error } = await db.from(registry)
        .update({ meta: { ...previous.meta, policy: cmd.policy }, updated_at: new Date().toISOString() })
        .eq('id', previous.id).eq('server_id', server.id).eq('owner_id', owner)
        .eq('kind', 'firewall').eq('state', 'active').eq('updated_at', previous.updated_at)
        .select('id').maybeSingle();
      if (error) throw new NetworkError(503, 'Name change not confirmed. Refresh to verify.');
      check(data?.id === previous.id, 'The policy changed. Refresh before retrying.');
    } else {
      await execute(ctx, key, 'firewall.' + operation, plan);
    }
    confirmed = true;
    pending = cmd.action === 'reapply';
    return Response.json({ data: { confirmed: !pending, pending } }, { status: pending ? 202 : 200, headers });
  } catch (error) {
    pending = error instanceof NetworkError && error.uncertain;
    return problem(error);
  } finally {
    if (lock && !pending) await lock.release();
    if (operation) await AuditLogService.create({
      user_id: owner, user_role: 'user', service_type: 'compute', service_id: String(id), action: 'update',
      metadata: { operation: 'compute.firewall.' + operation, accepted: confirmed, review_required: pending && !confirmed },
      user_agent: req.headers.get('user-agent') ?? undefined,
    }).catch(() => console.warn('[firewall] Audit unavailable'));
  }
}
