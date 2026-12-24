import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Context, Item, Plan } from '@/lib/services/compute/providers/linode/network-registry';
import { execute, resourceName } from '@/lib/services/compute/providers/linode/network-registry';
import { firewallChange, policyRules } from '@/lib/services/compute/providers/linode/firewall-actions';
import { planAddress, planBackend } from '@/lib/services/compute/providers/linode/network-addresses';
import { migrationPreview, planLink, planUpgrade, planVpc } from '@/lib/services/compute/providers/linode/network-links';
import { networkChange } from '@/lib/services/compute/providers/linode/network-handler';
import { POST } from '@/app/api/services/compute/vms/[id]/network-resources/route';

const mocks = vi.hoisted(() => ({
  request: vi.fn(), grant: vi.fn(), rows: vi.fn(), audit: vi.fn(), release: vi.fn(), acquire: vi.fn(),
  update: vi.fn(), insert: vi.fn(), single: vi.fn(), machine: vi.fn(), user: vi.fn(),
}));
vi.mock('@/lib/services/linode/client', () => ({ LinodeClient: { request: mocks.request } }));
vi.mock('@/lib/services/compute/mutation-lock', () => ({ acquireVmMutation: mocks.acquire, VmLockError: class extends Error {} }));
vi.mock('@/lib/cooldown/userbased', () => ({ limitByUser: () => ({ allowed: true }) }));
vi.mock('@/lib/audit', () => ({ AuditLogService: { create: mocks.audit } }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => ({ auth: { getUser: mocks.user } }), createWorkerClient: () => db,
}));

function query(name: string) {
  const read = name.endsWith('allowances') ? mocks.grant : mocks.rows;
  return {
    select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), neq: vi.fn().mockReturnThis(),
    single: mocks.single, maybeSingle: mocks.machine,
    insert: mocks.insert.mockReturnThis(), update: mocks.update.mockReturnThis(),
    then(resolve: (data: unknown) => void) { resolve(read()); },
  };
}
const db = { from: query } as unknown as SupabaseClient;
const key = '9bb3f2b0-fa59-455d-aa90-83bbf533a839';
const server = { id: 5, instance: 72, region: 'us-east', name: 'web', owner: 'customer', status: 'stopped', ip: '192.0.2.1' };
const vm = { id: 72, region: server.region, tags: ['panel', 'owner:customer'], status: 'offline', interface_generation: 'legacy_config', ipv4: [server.ip] };
const selected = { key, revision: 'r1' };
const admin = { port: 22, management: '192.0.2.24/32', recovery_verified: true };
const config = { inbound: [{ network: '0.0.0.0/0', port: 443, protocol: 'TCP' as const }], outbound: [] };
const publicIp = { address: server.ip, public: true, type: 'ipv4', linode_id: 72 };
const privateIp = { address: '192.168.255.12', public: false, type: 'ipv4', linode_id: 72 };
const ips = { ipv4: { public: [publicIp], private: [], vpc: [], reserved: [], shared: [] } };
const profile = { id: 7, interfaces: [{ purpose: 'public', primary: true }] };
const page = (data: unknown[]) => ({ page: 1, pages: 1, results: data.length, data });
const preview = { dry_run: true, config_id: 7, interfaces: [
  { default_route: { ipv4: true }, public: { ipv4: { addresses: [publicIp] } } },
] };
function item(props: Partial<Item>): Item {
  return { id: key, kind: 'firewall', server_id: 5, owner_id: 'customer', instance_id: 72, region: 'us-east',
    provider_ref: '29', meta: {}, state: 'active', updated_at: 'r1', ...props };
}
function context(props: Partial<Context> = {}): Context {
  return { server, db, vm, path: '/linode/instances/72', grants: {}, items: [], ...props };
}
function submit(body: unknown) {
  return POST(new Request('https://example.org', { method: 'POST', body: JSON.stringify(body) }),
    { params: Promise.resolve({ id: '5' }) });
}
const allocate = { action: 'allocate', name: 'web', acknowledged: true, kind: 'private_ipv4' };
beforeEach(() => {
  vi.resetAllMocks();
  mocks.acquire.mockResolvedValue({ release: mocks.release });
  mocks.machine.mockResolvedValue({ data: { id: 5, name: 'web', provider: 'linode', location: 'us-east',
    linode_id: 72, ip: server.ip, status: 'stopped' } });
  mocks.user.mockResolvedValue({ data: { user: { id: 'customer' } } });
  mocks.rows.mockReturnValue({ data: [], count: 0 });
  mocks.grant.mockReturnValue({ data: [] });
  mocks.audit.mockResolvedValue(undefined);
});

describe('Network action boundary and recovery', () => {
  it('rejects forged provider fields, missing confirmation and disallowed provider state', async () => {
    expect(networkChange.safeParse({ ...allocate, provider_id: 99 }).success).toBe(false);
    expect((await submit({ ...allocate, acknowledged: false })).status).toBe(400);
    expect(mocks.acquire).not.toHaveBeenCalled();
    mocks.request.mockResolvedValueOnce({ ...vm, tags: ['panel', 'owner:other'] });
    expect((await submit(allocate)).status).toBe(409);
    expect(mocks.release).toHaveBeenCalledTimes(1);
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it('requires an explicit allowance before address allocation', async () => {
    mocks.request.mockResolvedValueOnce(vm).mockResolvedValueOnce(ips);
    expect((await submit(allocate)).status).toBe(409);
    expect(mocks.request.mock.calls.every(([method]) => method === 'GET')).toBe(true);
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it('reserves once, verifies the assigned address, marks active and releases the VM', async () => {
    mocks.grant.mockReturnValue({ data: [{ kind: 'private_ipv4', config: {} }] });
    mocks.single.mockImplementation(() => ({ data: { id: mocks.insert.mock.calls[0][0].id } }));
    mocks.request.mockResolvedValueOnce(vm).mockResolvedValueOnce(ips)
      .mockResolvedValueOnce(privateIp).mockResolvedValueOnce({ ipv4: { ...ips.ipv4, private: [privateIp] } });
    expect((await submit(allocate)).status).toBe(200);
    expect(mocks.acquire).toHaveBeenCalledWith(5, 'network');
    expect(mocks.insert.mock.calls[0][0]).toMatchObject({ owner_id: 'customer', instance_id: 72, state: 'pending' });
    expect(mocks.request.mock.calls[2]).toEqual(['POST', '/linode/instances/72/ips', { public: false, type: 'ipv4' }, expect.objectContaining({ retry: false })]);
    expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ state: 'active', provider_ref: privateIp.address }));
    expect(mocks.release).toHaveBeenCalledOnce();
  });

  it('explains a provider approval requirement without retaining the rejected allocation', async () => {
    mocks.grant.mockReturnValue({ data: [{ kind: 'public_ipv4', config: {} }] });
    mocks.single.mockImplementation(() => ({ data: { id: mocks.insert.mock.calls[0][0].id } }));
    mocks.request.mockResolvedValueOnce(vm).mockResolvedValueOnce(ips).mockRejectedValueOnce({
      status: 400, message: 'Additional IPv4 addresses require technical justification.',
    });
    const response = await submit({ ...allocate, kind: 'public_ipv4' });
    expect(response.status).toBe(409);
    expect((await response.json()).message).toMatch(/prior approval/);
    expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ state: 'removed' }));
    expect(mocks.request.mock.calls.filter(([method]) => method === 'POST')).toHaveLength(1);
  });

  it('reports a missing VPC firewall without retrying with protection disabled', async () => {
    mocks.single.mockResolvedValue({ data: { id: key } });
    mocks.request.mockRejectedValueOnce({ status: 400, message: 'firewall_id: No default firewall has been defined for this interface type.' });
    const plan: Plan = { kind: 'vpc_link', path: '/linode/instances/72/interfaces', method: 'POST', meta: {},
      body: { vpc: { subnet_id: 12 } }, verify: vi.fn() };
    await expect(execute(context(), key, 'attach_vpc', plan)).rejects.toMatchObject({
      status: 409, message: expect.stringMatching(/default firewall/), uncertain: false,
    });
    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(mocks.request.mock.calls[0][2]).not.toHaveProperty('firewall_id');
    expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ state: 'removed' }));
    expect(plan.verify).not.toHaveBeenCalled();
  });

  it('does not replay or release ambiguous provider operations', async () => {
    mocks.grant.mockReturnValue({ data: [{ kind: 'private_ipv4', config: {} }] });
    mocks.single.mockImplementation(() => ({ data: { id: mocks.insert.mock.calls[0][0].id } }));
    mocks.request.mockResolvedValueOnce(vm).mockResolvedValueOnce(ips).mockRejectedValueOnce(new Error('timeout'));
    expect((await submit(allocate)).status).toBe(503);
    expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ state: 'review' }));
    expect(mocks.release).not.toHaveBeenCalled();
    expect(mocks.request.mock.calls.filter(([method]) => method === 'POST')).toHaveLength(1);
  });

  it('refuses a failed registry reservation before any external change', async () => {
    mocks.single.mockResolvedValue({ error: new Error('busy') });
    const plan: Plan = { kind: 'public_ipv4', path: '/ips', method: 'POST', meta: {}, verify: vi.fn() };
    await expect(execute(context(), key, 'allocate', plan)).rejects.toThrow(/reserve/);
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it('keeps a recovery identifier when a provider mutation returned an unexpected resource', async () => {
    mocks.single.mockResolvedValue({ data: { id: key } });
    mocks.request.mockResolvedValue({ id: 75, payload: 'internal' });
    const plan: Plan = { kind: 'vpc', path: '/vpcs', method: 'POST', meta: {},
      verify: vi.fn().mockRejectedValue(new Error('network unavailable')) };
    await expect(execute(context(), key, 'create_vpc', plan)).rejects.toMatchObject({ uncertain: true });
    expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ state: 'review', provider_ref: '75' }));
    expect(JSON.stringify(mocks.update.mock.calls)).not.toContain('internal');
  });

  it('deactivates a rejected allocation and releases the lease on a definitive refusal', async () => {
    mocks.grant.mockReturnValue({ data: [{ kind: 'private_ipv4', config: {} }] });
    mocks.single.mockImplementation(() => ({ data: { id: mocks.insert.mock.calls[0][0].id } }));
    mocks.request.mockResolvedValueOnce(vm).mockResolvedValueOnce(ips).mockRejectedValueOnce({ status: 400 });
    expect((await submit(allocate)).status).toBe(409);
    expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ state: 'removed' }));
    expect(mocks.release).toHaveBeenCalledOnce();
  });
});

describe('Network eligibility', () => {
  it('keeps the operator management rule first and restricts outbound deny scope', () => {
    const access = { port: 22, network: admin.management };
    const rules = policyRules(config, access);
    expect(rules.inbound[0]).toMatchObject({ action: 'ACCEPT', ports: '22', addresses: { ipv4: [admin.management] } });
    expect(rules.outbound_policy).toBe('ACCEPT');
    expect(() => policyRules({ ...config, outbound: config.inbound }, access)).toThrow(/Outbound/);
    expect(() => policyRules({ ...config, outbound: [{ protocol: 'TCP', network: admin.management, port: 8443 }] }, access)).toThrow();
  });

  it('builds a dedicated policy for the verified public interface only', async () => {
    mocks.request.mockResolvedValueOnce({ interfaces: [{ id: 71, public: {} }] }).mockResolvedValueOnce(page([]));
    const plan = await firewallChange(context({ vm: { ...vm, interface_generation: 'linode' }, grants: { firewall: admin } }), key, 'create', config);
    expect(plan.body).toMatchObject({ devices: { linode_interfaces: [71] }, label: resourceName(key) });
  });

  it('blocks shared, default or externally changed firewalls even if tags match', async () => {
    const target = { type: 'linode', id: 72 };
    const policy = { id: 29, label: resourceName(key), tags: ['owner:customer', 'panel', 'vm-policy:' + key],
      status: 'enabled', rules: { version: 7, fingerprint: 'new', inbound: [], outbound: [] } };
    const registry = item({ meta: { version: 7, fingerprint: 'old', target: 72, type: 'linode' } });
    for (const [defaultId, devices] of [[29, [target]], [null, [target, { id: 80, type: 'linode' }]], [null, [target]]]) {
      mocks.request.mockResolvedValueOnce(page([profile]))
        .mockResolvedValueOnce(page([{ ...policy, entities: [target] }]))
        .mockResolvedValueOnce({ default_firewall_ids: { linode: defaultId, nodebalancer: null, public_interface: null, vpc_interface: null } })
        .mockResolvedValueOnce(policy)
        .mockResolvedValueOnce(page((devices as object[]).map(entity => ({ entity }))));
      await expect(firewallChange(context({ items: [registry] }), key, 'delete', undefined, selected)).rejects.toThrow();
    }
    expect(mocks.request.mock.calls.every(([method]) => method === 'GET')).toBe(true);
  });

  it('restores only an explicitly approved single detached firewall and rechecks before and after', async () => {
    const target = { type: 'linode', id: 72 };
    const rule = { action:'ACCEPT', protocol:'TCP', ports:'22', addresses:{ipv4:[admin.management]} };
    const policy = {
      id:29, tags:['panel','owner:customer','vm-policy:'+key], label:resourceName(key), status:'enabled',
      rules:{version:1,fingerprint:'first',inbound:[rule],outbound:[]},
    };
    const previous=item({meta:{version:1,fingerprint:'first',target:72,type:'linode',management:admin.management,port:22}});
    const request=(revision:string)=>firewallChange(context({
      items:[previous],grants:{firewall:{...admin,restore_revision:revision}},
    }),key,'restore',undefined,selected);
    await expect(request('stale')).rejects.toThrow(/operator approval/);
    const snapshot=(attached:boolean)=>{
      const entities=attached?[target]:[];
      mocks.request.mockResolvedValueOnce(page(attached?[{...policy,entities}]:[]))
        .mockResolvedValueOnce({default_firewall_ids:{linode:null,nodebalancer:null,public_interface:null,vpc_interface:null}})
        .mockResolvedValueOnce({...policy,entities})
        .mockResolvedValueOnce(page(entities.map(entity=>({entity}))));
    };
    mocks.request.mockResolvedValueOnce(page([profile]));
    snapshot(false);
    const plan=await request('r1');
    expect(plan).toMatchObject({method:'PUT',path:'/linode/instances/72/firewalls',body:{firewall_ids:[29]}});
    snapshot(true);
    await expect(plan.preflight!()).rejects.toThrow(/empty/);
    snapshot(false);
    await plan.preflight!();
    snapshot(true);
    expect(await plan.verify({})).toMatchObject({reference:'29'});
  });

  it('allows replacement only after re-verifying the exact owned firewall and rule version', async () => {
    const target = { type: 'linode', id: 72 };
    const firewall = {
      id: 29, tags: ['panel', 'owner:customer', 'vm-policy:' + key], label: resourceName(key),
      status: 'enabled', rules: { version: 1, fingerprint: 'first', inbound: [], outbound: [] },
    };
    const registry = item({ meta: {
      version: 1, fingerprint: 'first', target: 72, type: 'linode', management: admin.management, port: 22,
    } });
    mocks.request.mockResolvedValueOnce(page([profile]))
      .mockResolvedValueOnce(page([{ ...firewall, entities: [target] }]))
      .mockResolvedValueOnce({ default_firewall_ids: { linode: null, nodebalancer: null, public_interface: null, vpc_interface: null } })
      .mockResolvedValueOnce(firewall).mockResolvedValueOnce(page([{ entity: target }]));
    const result = await firewallChange(context({ items: [registry], grants: { firewall: admin } }), key, 'update', config, selected);
    expect(result).toMatchObject({ method: 'PUT', path: '/networking/firewalls/29/rules',
      body: { inbound_policy: 'DROP', outbound_policy: 'ACCEPT' } });
  });

  it('refuses address release for a stale registry revision', async () => {
    mocks.request.mockResolvedValueOnce(ips);
    const row = item({ kind: 'public_ipv4', updated_at: 'later' });
    await expect(planAddress(context({ items: [row] }), 'public_ipv4', selected)).rejects.toThrow(/resource changed/);
  });

  it('avoids deleting the original IP or one already assigned to a load balancer', async () => {
    const primary = item({ kind: 'public_ipv4', provider_ref: publicIp.address });
    mocks.request.mockResolvedValueOnce(ips);
    await expect(planAddress(context({ items: [primary] }), 'public_ipv4', selected)).rejects.toThrow(/secondary/);
    const second = item({ kind: 'private_ipv4', provider_ref: privateIp.address });
    mocks.request.mockResolvedValueOnce({ ipv4: { ...ips.ipv4, private: [privateIp] } }).mockResolvedValueOnce(page([{ id: 1 }]));
    await expect(planAddress(context({ items: [second], vm: { ...vm, ipv4: [server.ip, privateIp.address] } }),
      'private_ipv4', selected)).rejects.toThrow(/secondary/);
  });

  it('verifies the specific secondary IP before release and rejects reassigned addresses', async () => {
    const second = item({ kind: 'private_ipv4', provider_ref: privateIp.address });
    const candidate = context({ items: [second], vm: { ...vm, ipv4: [server.ip, privateIp.address] } });
    for (const entry of [privateIp, { ...privateIp, linode_id: 43 }]) {
      mocks.request.mockResolvedValueOnce({ ipv4: { ...ips.ipv4, private: [privateIp] } })
        .mockResolvedValueOnce(page([])).mockResolvedValueOnce(entry);
    }
    const change = await planAddress(candidate, 'private_ipv4', selected);
    expect(change).toMatchObject({ method: 'DELETE', path: '/linode/instances/72/ips/192.168.255.12' });
    await expect(planAddress(candidate, 'private_ipv4', selected)).rejects.toThrow(/directly assigned/);
  });

  it('restricts balancer assignments to an operator-bound listener and private address', async () => {
    const authorization = { balancer: 8, listener: 13, port: 8443, binding: key };
    const instance = context({ grants: { lb_node: authorization }, items: [item({ kind: 'private_ipv4', provider_ref: privateIp.address })] });
    mocks.request.mockResolvedValueOnce({ id: 8, tags: ['owner:other'] });
    await expect(planBackend(instance, key)).rejects.toThrow(/balancer/);
    mocks.request.mockResolvedValueOnce({ id: 8, region: vm.region, backend_connectivity: 'legacy', tags: [vm.tags[1], 'vm-pool:' + key] })
      .mockResolvedValueOnce({ id: 13, nodebalancer_id: 8, protocol: 'tcp' }).mockResolvedValueOnce(page([]))
      .mockResolvedValueOnce({ ipv4: { ...ips.ipv4, private: [privateIp] } });
    const plan = await planBackend(instance, key);
    expect(plan.path).toBe('/nodebalancers/8/configs/13/nodes');
    expect(plan.body).toMatchObject({ address: '192.168.255.12:8443' });
  });

  it('builds an owner-region VPC and rejects subnets with NAT gateways', async () => {
    const plan = await planVpc(context({ grants: { vpc: {} } }), key, 42);
    const label = resourceName(key);
    expect(plan.body?.subnets).toEqual([{ label, ipv4: '10.89.42.0/24' }]);
    await expect(plan.verify({ id: 11, label, region: vm.region, subnets: [{ id: 3, label, ipv4: '10.89.42.0/24', natgateway: {} }] }))
      .rejects.toThrow(/external changes/);
  });

  it('adds only a secondary VLAN, with server-generated network names on either generation', async () => {
    const grants = { vlan: { group: key } };
    mocks.request.mockResolvedValueOnce(page([profile])).mockResolvedValueOnce(page([]));
    const legacy = await planLink(context({ grants }), 'vlan', 2);
    expect(legacy.path).toBe('/linode/instances/72/configs/7/interfaces');
    expect(legacy.body).toMatchObject({ purpose: 'vlan', primary: false, ipam_address: '172.27.0.2/24' });
    mocks.request.mockResolvedValueOnce({ interfaces: [{ id: 7, public: {}, default_route: { ipv4: true } }] }).mockResolvedValueOnce(page([]));
    const current = await planLink(context({ grants, vm: { ...vm, interface_generation: 'linode' } }), 'vlan', 3);
    expect(current.body).toEqual({ vlan: { vlan_label: legacy.body?.label, ipam_address: '172.27.0.3/24' } });
  });

  it('previews an eligible conversion again before allowing a permanent upgrade', async () => {
    const candidate = context({ grants: { upgrade: {} } });
    for (let i = 0; i < 3; i++) mocks.request.mockResolvedValueOnce(page([profile])).mockResolvedValueOnce(ips)
      .mockResolvedValueOnce(page([])).mockResolvedValueOnce(page([])).mockResolvedValueOnce(preview);
    const result = await migrationPreview(candidate);
    await expect(planUpgrade(candidate, 'bad')).rejects.toThrow(/configuration changed/);
    const plan = await planUpgrade(candidate, result.token);
    expect(plan.body).toEqual({ config_id: 7, dry_run: false });
    const posted = mocks.request.mock.calls.filter(([method]) => method === 'POST');
    expect(posted).toHaveLength(3);
    expect(posted.every(([, , body]) => body.dry_run === true)).toBe(true);
  });
});
