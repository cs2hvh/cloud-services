import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Context, Item, Raw } from '@/lib/services/compute/providers/linode/network-registry';
import { execute, resourceName } from '@/lib/services/compute/providers/linode/network-registry';
import { planLink } from '@/lib/services/compute/providers/linode/network-links';
import { networkChange, networkInventory } from '@/lib/services/compute/providers/linode/network-handler';
import { vpcPolicy } from '@/lib/services/compute/providers/linode/network-vpc-firewall';

const request = vi.hoisted(() => vi.fn());
vi.mock('@/lib/services/linode/client', () => ({ LinodeClient: { request } }));
vi.mock('@/lib/supabase/server', () => ({ createWorkerClient: vi.fn() }));
vi.mock('@/lib/audit', () => ({ AuditLogService: {} }));

const grant = { firewall_id: 56472, firewall_binding: '745221dc-2cd2-4a56-98d3-3686fefd29c5' };
const key = '1ff4b820-4acb-44c7-9552-c66d9c64086a';
const selection = { key, revision: 'r1' };
const owner = 'customer';
const tags = ['panel', 'owner:' + owner, 'vm:7', 'vm-vpc:' + grant.firewall_binding];
const server = { id: 7, instance: 99, owner, status: 'stopped', name: 'vm', ip: '192.0.2.3', region: 'us-east' };
const network: Item = {
  id: 'b3bb529e-bd2f-4e8e-a081-104d1ab5d8b3', kind: 'vpc', owner_id: owner, region: server.region,
  server_id: 7, instance_id: 99, state: 'active', updated_at: 'r1', provider_ref: '31',
  meta: { subnet: 19, cidr: '10.89.1.0/24' },
};
const target = { type: 'linode_interface', id: 14, parent_entity: { id: 99, type: 'linode' } };
const page = (data: unknown[]) => ({ data, page: 1, pages: 1, results: data.length });

function fixture(config: Raw = grant, legacy = false) {
  request.mockReset();
  const live = {
    grant: config,
    policy: { id: grant.firewall_id, status: 'enabled', tags, entities: [] as Raw[] },
    devices: [] as Raw[],
    defaults: { linode: null, public_interface: null, vpc_interface: null as number | null, nodebalancer: null },
    linked: false,
    reported: grant.firewall_id as number | null,
  };
  const changes: Raw[] = [];
  const db = { from() {
    return {
      select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), neq: vi.fn().mockReturnThis(),
      maybeSingle: async () => ({ data: { config: live.grant } }),
      update(value: Raw) { changes.push(value); return this; },
      insert: vi.fn().mockReturnThis(), single: async () => ({ data: { id: key } }),
      then(resolve: (value: unknown) => void) {
        resolve({ data: ctx.items, count: ctx.items.length });
      },
    };
  } } as unknown as SupabaseClient;
  const ctx: Context = {
    db, server, grants: { vpc: config }, path: '/linode/instances/99', items: [],
    vm: { id: 99, region: server.region, status: 'offline', tags: tags.slice(0, 2),
      interface_generation: legacy ? 'legacy_config' : 'linode' },
  };
  const assign = (connected: boolean) => {
    live.linked = connected;
    live.policy.entities = connected ? [target] : [];
    live.devices = connected ? [{ entity: target }] : [];
  };
  const base = '/networking/firewalls/' + grant.firewall_id;
  request.mockImplementation(async (method: string, path: string) => {
    if (method !== 'GET') {
      if (method === 'POST' && path === ctx.path + '/interfaces') {
        assign(true);
        return { id: 14, firewall_id: live.reported };
      }
      throw new Error('Unexpected mutation');
    }
    if (path === ctx.path) return ctx.vm;
    if (path === ctx.path + '/interfaces') return { interfaces: [
      { id: 1, public: {}, default_route: { ipv4: true } },
      ...(live.linked ? [{ id: 14, firewall_id: live.reported, vpc: { vpc_id: 31, subnet_id: 19 },
        default_route: { ipv4: false } }] : []),
    ] };
    if (path === ctx.path + '/configs?page_size=500') return page([{ id: 77, interfaces: [{ purpose: 'public' }] }]);
    if (path === '/vpcs/31') return { id: 31, region: server.region, label: resourceName(network.id), subnets: [
      { id: 19, label: resourceName(network.id), ipv4: network.meta.cidr,
        linodes: live.linked ? [{ id: 99, interfaces: [{ id: 14 }] }] : [] },
    ] };
    if (path === '/networking/firewalls/settings') return { default_firewall_ids: live.defaults };
    if (path === base) return live.policy;
    if (path === base + '/devices?page_size=500') return page(live.devices);
    if (path === ctx.path + '/nodebalancers?page_size=500') return page([]);
    throw new Error('Unexpected read');
  });
  const plan = () => planLink(ctx, 'vpc_link', null, network);
  async function attach() {
    const change = await plan();
    await change.preflight?.();
    assign(true);
    const verified = await change.verify({ id: 14 });
    ctx.items = [{ ...network, id: key, kind: 'vpc_link', provider_ref: verified.reference, meta: verified.meta! }];
    return change;
  }
  return { ctx, live, changes, assign, plan, attach };
}

describe('Dedicated VPC firewall assignment', () => {
  it('attaches, releases and reuses a dedicated policy, without disclosing it to the customer', async () => {
    const { ctx, assign, plan, attach } = fixture();
    const change = await attach();
    expect(change.body).toEqual({
      firewall_id: grant.firewall_id, vpc: { subnet_id: 19, ipv4: { addresses: [{ address: 'auto', primary: true }] } },
      default_route: { ipv4: false },
    });
    expect(ctx.items[0].meta).toMatchObject({ firewall: grant.firewall_id, firewall_binding: grant.firewall_binding });
    const inventory = JSON.stringify(await networkInventory(ctx));
    expect(inventory).not.toContain(String(grant.firewall_id));
    expect(inventory).not.toContain(grant.firewall_binding);
    ctx.grants = {}; // Existing records can be detached even after grant revocation.
    const remove = await planLink(ctx, 'vpc_link', null, network, selection);
    expect(remove.path).toBe('/linode/instances/99/interfaces/14');
    await remove.preflight?.();
    assign(false);
    await expect(remove.verify({})).resolves.toEqual({ reference: '14' });
    ctx.items = [];
    ctx.grants = { vpc: grant };
    expect((await plan()).body?.firewall_id).toBe(grant.firewall_id);
  });

  it('keeps the default path and legacy profiles unchanged', async () => {
    const defaults = fixture({});
    const change = await defaults.plan();
    expect(change.body).not.toHaveProperty('firewall_id');
    defaults.assign(true);
    await expect(change.verify({ id: 14 })).resolves.toMatchObject({ meta: { firewall: grant.firewall_id } });
    defaults.live.reported = null;
    await expect(change.verify({ id: 14 })).rejects.toThrow();
    const legacy = fixture(grant, true);
    expect((await legacy.plan()).body).toEqual({ purpose: 'vpc', subnet_id: 19, primary: false });
  });

  it('rejects malformed or user-selected IDs including the opt-out sentinel', () => {
    expect(vpcPolicy({})).toBeNull();
    for (const config of [{ firewall_id: 3 }, { firewall_binding: grant.firewall_binding },
      { ...grant, firewall_id: -1 }, { ...grant, firewall_id: 0 }, { ...grant, firewall_id: '77' },
      { ...grant, firewall_binding: 'not-a-uuid' }, { ...grant, override: true }]) {
      expect(() => vpcPolicy(config)).toThrow();
    }
    expect(networkChange.safeParse({
      action: 'attach_vpc', name: 'vm', acknowledged: true, ...selection, ...grant,
    }).success).toBe(false);
  });

  it('refuses disabled, shared, default, foreign, mis-tagged and unverified resources', async () => {
    const faults: ((f: ReturnType<typeof fixture>) => void)[] = [
      ({ live }) => { live.policy.status = 'disabled'; },
      ({ live }) => { live.policy.id = 77; },
      ({ live }) => { live.policy.tags = tags.slice(0, 3); },
      ({ live }) => { live.policy.tags = [...tags, 'extra']; },
      ({ live }) => { live.policy.tags = tags.map(tag => tag === 'vm:7' ? 'vm:8' : tag); },
      ({ live }) => { live.policy.tags = tags.map(tag => tag === 'owner:customer' ? 'owner:other' : tag); },
      ({ live }) => { live.policy.entities = [target]; },
      ({ live }) => { live.devices = [{ entity: target }]; },
      ({ live }) => { live.defaults.vpc_interface = grant.firewall_id; },
      ({ ctx }) => { ctx.vm.tags = ['panel', 'owner:foreign']; },
    ];
    for (const fault of faults) {
      const input = fixture();
      fault(input);
      await expect(input.plan()).rejects.toThrow();
      expect(request.mock.calls.every(([method]) => method === 'GET')).toBe(true);
    }
  });

  it('stops after a revoked allowance or newly occupied firewall between planning and execution', async () => {
    const { ctx, live, changes, plan } = fixture();
    const change = await plan();
    live.grant = {};
    await expect(execute(ctx, key, 'attach_vpc', change)).rejects.toThrow(/allowance changed/);
    expect(changes.at(-1)).toMatchObject({ state: 'removed' });
    live.grant = grant;
    live.devices = [{ entity: target }];
    await expect(execute(ctx, key, 'attach_vpc', change)).rejects.toThrow(/unassigned/);
    expect(request.mock.calls.every(([method]) => method === 'GET')).toBe(true);
  });

  it('quarantines a reply with no protected interface rather than retrying the POST', async () => {
    const { ctx, live, changes, plan } = fixture();
    live.reported = null;
    await expect(execute(ctx, key, 'attach_vpc', await plan())).rejects.toMatchObject({ uncertain: true });
    expect(request.mock.calls.filter(([method]) => method === 'POST')).toHaveLength(1);
    expect(changes.at(-1)).toMatchObject({ state: 'review', provider_ref: '14' });
  });

  it('detects a different device parent on assignment or removal, and bindings left after deletion', async () => {
    const { ctx, live, plan, assign } = fixture();
    const change = await plan();
    assign(true);
    const other = { entity: { ...target, parent_entity: { id: 100, type: 'linode' } } };
    live.devices = [other];
    await expect(change.verify({ id: 14 })).rejects.toThrow(/exclusively/);
    live.devices = [{ entity: target }];
    const result = await change.verify({ id: 14 });
    ctx.items = [{ ...network, id: key, kind: 'vpc_link', provider_ref: result.reference, meta: result.meta! }];
    live.devices.push(other);
    await expect(planLink(ctx, 'vpc_link', null, network, selection)).rejects.toThrow(/exclusively/);
    live.devices.pop();
    const release = await planLink(ctx, 'vpc_link', null, network, selection);
    live.linked = false;
    await expect(release.verify({})).rejects.toThrow(/unassigned/);
  });
});
