import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Context, Item, Raw } from '@/lib/services/compute/providers/linode/network-registry';
import { resourceName } from '@/lib/services/compute/providers/linode/network-registry';
import { readInterfaces } from '@/lib/services/compute/providers/linode/interfaces';
import { editOptions, planNetworkEdit } from '@/lib/services/compute/providers/linode/network-updates';
import { networkChange } from '@/lib/services/compute/providers/linode/network-handler';
import { firewallChange } from '@/lib/services/compute/providers/linode/firewall-actions';
import { createHash } from 'node:crypto';

const request = vi.hoisted(() => vi.fn());
vi.mock('@/lib/services/linode/client', () => ({ LinodeClient: { request } }));
vi.mock('@/lib/supabase/server', () => ({ createWorkerClient: vi.fn() }));
vi.mock('@/lib/audit', () => ({ AuditLogService: {} }));

const key = '575157fd-6c47-487e-924a-340f854fdfac';
const group = '619fbc66-a7a6-4f75-b24f-fc0ccf23b93a';
const ip = '192.0.2.1';
const server = { owner: 'user', instance: 8, id: 12, region: 'us-west', status: 'stopped', name: 'host', ip };
const selection = { key, revision: 'v1' };
const cidr = '10.89.4.0/24';
const address = '10.89.4.6';
const path = '/linode/instances/8';
const profile = path + '/configs/7/interfaces';
const pool = resourceName(createHash('sha256').update(JSON.stringify([server.owner, server.region, group])).digest('hex'));
const page = (data: unknown[]) => ({ data, page: 1, pages: 1, results: data.length });
const network: Item = {
  id: group, server_id: 12, owner_id: 'user', instance_id: 8, region: 'us-west', provider_ref: '41',
  kind: 'vpc', updated_at: 'v1', meta: { subnet: 4, cidr }, state: 'active',
};
const newAddress = { action: 'set_vpc_address' as const, current: address, host: 9, ...selection };

function fixture(legacy: boolean, withVlan = false) {
  const model = legacy ? 'legacy_config' : 'linode';
  const vm = { id: 8, region: 'us-west', interface_generation: model, status: 'offline', ipv4: [ip] };
  const link: Item = { ...network, kind: 'vpc_link', id: key, provider_ref: '2',
    meta: { profile: legacy ? 7 : null, firewall: null, network: group, vpc: 41, subnet: 4, cidr } };
  const vlan: Item = { ...network, kind: 'vlan', id: '2939018b-8a76-4f11-9c60-16a8b22c6697', provider_ref: '3',
    meta: { profile: 7, group, ip: '172.27.0.45/24', label: pool } };
  const query = {
    select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), neq: vi.fn().mockReturnThis(),
    then(resolve: (r: unknown) => void) { const kind = this.eq.mock.calls.at(-1)?.[1]; resolve({ data: [kind === 'vlan' ? vlan : link], count: 1 }); },
  };
  const ctx: Context = { db: { from: () => query } as unknown as SupabaseClient, server, vm, path,
    items: withVlan ? [link, vlan] : [link], grants: { vpc: {}, vlan: { group } } };
  const pub: Raw = legacy ? { id: 1, purpose: 'public', primary: true } :
    { id: 1, public: { ipv4: { addresses: [{ address: ip, primary: true }] } }, default_route: { ipv4: true }, firewall_id: 88 };
  const priv: Raw = legacy ? { id: 2, purpose: 'vpc', vpc_id: 41, subnet_id: 4, primary: false, ipv4: { vpc: address } } :
    { id: 2, default_route: { ipv4: false }, vpc: { vpc_id: 41, subnet_id: 4, ipv4: { addresses: [{ address, primary: true }] } } };
  const peers: Raw[] = [pub, priv];
  if (withVlan) peers.push({ id: 3, purpose: 'vlan', label: pool, ipam_address: vlan.meta.ip, primary: false });
  const routes: Raw = { ipv4_interface_id: 1, ipv6_interface_id: 1, ipv4_eligible_interface_ids: [1, 2] };
  const profilePath = legacy ? profile : path + '/interfaces';
  request.mockImplementation(async (_method, url: string) => {
    if (url === path) return vm;
    if (url === '/vpcs/41') return {
      id: 41, label: resourceName(group), region: 'us-west', subnets: [{ id: 4, label: resourceName(group), ipv4: cidr,
        linodes: [{ id: 8, interfaces: [{ id: 2 }] }] }],
    };
    if (url === path + '/configs?page_size=500') return page([{ id: 7, interfaces: peers }]);
    if (url === profilePath) return legacy ? peers : { interfaces: peers };
    if (url === path + '/interfaces/settings') return { default_route: routes };
    if (url === '/networking/vlans?page_size=100') return page([{ label: pool, region: 'us-west', linodes: [8] }]);
    if (url.endsWith('/firewalls?page_size=500')) return page([{ id: 88, status: 'enabled', label: 'private' }]);
    if (url.startsWith(profilePath + '/')) return peers.find(row => row.id === Number(url.split('/').at(-1)));
    throw new Error('Unsupported test request');
  });
  return { ctx, pub, priv, peers, routes, vlan, profilePath };
}

beforeEach(() => { request.mockReset(); });

describe('VM interface reads and updates', () => {
  it.each([true, false])('reads only discovered endpoints and projects linked firewall counts (profile=%s)', async legacy => {
    const { profilePath } = fixture(legacy);
    const result = await readInterfaces(8, 'user', '2026-01-01');
    expect(request).toHaveBeenCalledWith('GET', profilePath, undefined, expect.anything());
    expect(request).toHaveBeenCalledWith('GET', profilePath + '/2', undefined, expect.anything());
    expect(result.groups[0].adapters[0].verified).toBe(true);
    if (!legacy) {
      expect(result.groups[0].adapters[0]).toMatchObject({ firewallCount: 1, firewall: true });
      expect(JSON.stringify(result)).not.toMatch(/private|_id/);
    }
  });

  it.each([true, false])('confirms a single managed private address, preserving routes (profile=%s)', async legacy => {
    const { ctx, priv, profilePath } = fixture(legacy);
    const plan = await planNetworkEdit(ctx, network, newAddress);
    expect(plan.path).toBe(profilePath + '/2');
    expect(JSON.stringify(plan.body)).not.toMatch(/default_route|nat_1_1|firewall_id/);
    const address = '10.89.4.9';
    if (legacy) priv.ipv4 = { vpc: address };
    else priv.vpc = { vpc_id: 41, subnet_id: 4, ipv4: { addresses: [{ address, primary: true }] } };
    expect(await plan.verify({})).toMatchObject({ reference: '2', meta: { address } });
  });

  it('refuses VPC updates that would replace NAT addresses or other assignments', async () => {
    const { ctx, priv } = fixture(false);
    priv.vpc = { vpc_id: 41, subnet_id: 4, ipv4: { addresses: [{ address, primary: true, nat_1_1_address: ip }] } };
    await expect(planNetworkEdit(ctx, network, newAddress)).rejects.toThrow(/NAT/);
    priv.vpc = { vpc_id: 41, subnet_id: 4, ipv4: { addresses: [{ address, primary: true }, { address: '10.89.4.13' }] } };
    await expect(planNetworkEdit(ctx, network, newAddress)).rejects.toThrow(/single/);
  });

  it('keeps the public adapter first and verifies the exact order after swapping managed slots', async () => {
    const { ctx, vlan, peers } = fixture(true, true);
    const cmd = { action: 'order_private' as const, first: 'vlan' as const, ...selection, vlanKey: vlan.id, vlanRevision: vlan.updated_at };
    const change = await planNetworkEdit(ctx, network, cmd);
    expect(change).toMatchObject({ method: 'POST', path: profile + '/order', body: { ids: [1, 3, 2] } });
    await expect(change.verify({})).rejects.toThrow(/order/);
    [peers[1], peers[2]] = [peers[2], peers[1]];
    expect(await change.verify({})).toMatchObject({ reference: '2' });
    peers[1].id = 56;
    await expect(planNetworkEdit(ctx, network, cmd)).rejects.toThrow(/VLAN/);
  });

  it('sets only the public route preference and never displaces an existing route', async () => {
    const { ctx, pub, routes } = fixture(false);
    pub.default_route = { ipv4: false };
    const cmd = { action: 'prefer_public' as const, ...selection };
    routes.ipv4_interface_id = 2;
    await expect(planNetworkEdit(ctx, network, cmd)).rejects.toThrow(/another interface/);
    routes.ipv4_interface_id = null;
    const change = await planNetworkEdit(ctx, network, cmd);
    expect(change.body).toEqual({ default_route: { ipv4_interface_id: 1, ipv6_interface_id: 1 } });
    expect(change.path).toEqual(path + '/interfaces/settings');
    pub.default_route = { ipv4: true };
    routes.ipv4_interface_id = 1;
    expect(await change.verify({})).toMatchObject({ reference: '2' });
    const legacy = fixture(true);
    legacy.pub.primary = false;
    const pin = await planNetworkEdit(legacy.ctx, network, cmd);
    expect(pin).toMatchObject({ path: profile + '/1', body: { primary: true } });
    legacy.pub.primary = true;
    expect(await pin.verify({})).toMatchObject({ reference: '2' });
  });

  it('documents unsupported options and refuses raw IDs and stale addresses', async () => {
    const { ctx } = fixture(false);
    const options = await editOptions(ctx, network);
    expect(options?.orderReason).toMatch(/fixed/);
    expect(options?.pinReason).toMatch(/already preferred/);
    const base = { ...newAddress, name: 'host', acknowledged: true };
    expect(networkChange.safeParse(base).success).toBe(true);
    expect(networkChange.safeParse({ ...base, interface_id: 1 }).success).toBe(false);
    expect(networkChange.safeParse({ ...base, host: 254 }).success).toBe(false);
    await expect(planNetworkEdit(ctx, network, { ...newAddress, current: '10.89.4.99' })).rejects.toThrow(/changed/);
  });
});

describe('Dedicated firewall apply', () => {
  it('requires a verified recovery rule and does not replace the assignment or rules', async () => {
    const { ctx } = fixture(true);
    const management = '192.0.2.6/32';
    ctx.grants.firewall = { management, port: 22, recovery_verified: true };
    ctx.items = [{ ...network, kind: 'firewall', id: key, provider_ref: '43',
      meta: { management, port: 22, target: 8, type: 'linode', version: 4, fingerprint: 'verified' } }];
    const entity = { type: 'linode', id: 8 };
    const rule = { action: 'ACCEPT', protocol: 'TCP', ports: '22', addresses: { ipv4: ['0.0.0.0/0'] } };
    const policy = { id: 43, status: 'enabled', label: resourceName(key), tags: ['panel', 'owner:user', 'vm-policy:' + key],
      rules: { version: 4, fingerprint: 'verified', inbound: [rule], outbound: [] } };
    request.mockImplementation(async (_method, url: string) => {
      if (url.endsWith('/configs?page_size=500')) return page([{ interfaces: [{ purpose: 'public' }] }]);
      if (url.endsWith('/firewalls?page_size=500')) return page([{ id: 43, entities: [entity] }]);
      if (url.endsWith('/settings')) return { default_firewall_ids: { linode: null, nodebalancer: null, public_interface: null, vpc_interface: null } };
      if (url.endsWith('/devices?page_size=500')) return page([{ entity }]);
      if (url.endsWith('/43')) return policy;
      throw new Error('Unexpected');
    });
    await expect(firewallChange(ctx, key, 'reapply', undefined, selection)).rejects.toThrow(/management access/);
    rule.addresses.ipv4 = [management];
    const plan = await firewallChange(ctx, key, 'reapply', undefined, selection);
    expect(plan).toMatchObject({ path: path + '/firewalls/apply', method: 'POST', body: {} });
    await expect(plan.verify({})).resolves.toEqual({ reference: '43' });
  });
});
