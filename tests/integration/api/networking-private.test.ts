import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from '@/app/api/services/networking/networks/route';
import { GET as detail, POST } from '@/app/api/services/networking/networks/[id]/route';
import { networkChange, networkInventory } from '@/lib/services/compute/providers/linode/network-handler';
import { matchVpc, providerLabel } from '@/lib/services/networking/networks/shape';
import type { Context, Item } from '@/lib/services/compute/providers/linode/network-registry';

const m = vi.hoisted(() => ({
  user: vi.fn(), db: vi.fn(), rate: vi.fn(), provider: vi.fn(), lease: vi.fn(),
  release: vi.fn(), audit: vi.fn(),
}));
vi.mock('@/lib/services/linode/client', () => ({ LinodeClient: { request: m.provider } }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => ({ auth: { getUser: m.user } }), createWorkerClient: m.db,
}));
vi.mock('@/lib/audit', () => ({ AuditLogService: { create: m.audit } }));
vi.mock('@/lib/cooldown/userbased', () => ({ limitByUser: m.rate }));
vi.mock('@/lib/services/compute/mutation-lock', () => ({ acquireVmMutation: m.lease, VmLockError: class extends Error {} }));

const owner = 'aae0bff1-bd24-48f4-a309-f84cc49d02d6';
const region = 'us-east';
const key = '75b435f7-2df5-4989-8472-a6ec8bfca746';
const second = '7edcc8ad-932b-4fdd-bfa9-576a5525cf61';
const page = (data: unknown[]) => ({ page: 1, pages: 1, results: data.length, data });
const request = () => new Request('https://cloud.example/api/networks');
const put = (command: Record<string, unknown>, id = '8') => POST(new Request('https://cloud.example/api/networks/' + id, {
  method: 'POST', body: JSON.stringify({ name: 'vm-' + id, acknowledged: true, ...command }),
}), { params: Promise.resolve({ id }) });
const writes = () => m.provider.mock.calls.filter(([method]) => method !== 'GET');

type RecordRow = Record<string, unknown>;
type Subnet = { id: number; label: string; ipv4: string; linodes: { id: number; interfaces: { id: number }[] }[] };

function fixture() {
  const resources: RecordRow[] = [];
  const loans = [8, 9].map(server_id => ({ server_id, owner_id: owner, kind: 'vpc', included: true, config: {} }));
  const tables: Record<string, RecordRow[]> = {
    servers: [8, 9, 10].map(id => ({
      id, owner_id: id === 10 ? 'other' : owner, name: 'vm-' + id, location: region, provider: 'linode', linode_id: 100 + id,
      billing_end: null, status: 'stopped', ip: '192.0.2.' + id, customer_delete_started_at: null,
    })),
    compute_vm_network_resources: resources,
    compute_vm_network_allowances: loans,
  };
  const db = {
    from(name: string) {
      const table = tables[name];
      if (!table) throw new Error('Unexpected query');
      let rows = table.slice();
      let patch: RecordRow | null = null;
      return {
        select() { return this; }, order() { return this; },
        eq(k: string, value: unknown) { rows = rows.filter(r => r[k] === value); return this; },
        is(k: string, value: unknown) { return this.eq(k, value); },
        neq(k: string, value: unknown) { rows = rows.filter(r => r[k] !== value); return this; },
        not(k: string, _op: string, value: unknown) { return this.neq(k, value); },
        in(k: string, values: unknown[]) { rows = rows.filter(r => values.includes(r[k])); return this; },
        update(data: RecordRow) { patch = data; return this; },
        insert(data: RecordRow) { table.push(data); rows = [data]; return this; },
        single() {
          if (rows.length !== 1) return { error: 'no single row' };
          if (patch) Object.assign(rows[0], patch);
          return { data: { ...rows[0] } };
        },
        maybeSingle() { return rows.length === 1 ? { data: { ...rows[0] } } : { data: null }; },
        then(done: (v: unknown) => void) { done({ data: rows.map(r => ({ ...r })), count: rows.length }); },
      };
    },
  };
  m.db.mockReturnValue(db);
  let vpc: { id: number; label: string; subnets: Subnet[]; ipv4: { range: string }[]; region: string } | null = null;
  const interfaces = [{ id: 73, public: {}, default_route: { ipv4: true }, firewall_id: 963 }] as RecordRow[];
  m.provider.mockImplementation(async (method: string, path: string, body: Record<string, unknown>) => {
    const instance = /^\/linode\/instances\/(108|109)$/.exec(path);
    if (instance && method === 'GET') return {
      id: Number(instance[1]), tags: ['panel', 'owner:' + owner], status: 'offline', region, interface_generation: 'linode',
    };
    if (method === 'POST' && path === '/vpcs') {
      const first = (body.subnets as Subnet[])[0];
      return vpc = { id: 55677, label: String(body.label), ipv4: body.ipv4 as { range: string }[], region,
        subnets: [{ ...first, id: 941, linodes: [] }] };
    }
    if (method === 'GET' && path === '/vpcs/55677') {
      if (!vpc) throw { code: 'NOT_FOUND' };
      return vpc;
    }
    if (method === 'PUT' && path === '/vpcs/55677' && vpc) return Object.assign(vpc, body);
    if (method === 'DELETE' && path === '/vpcs/55677') { vpc = null; return {}; }
    if (method === 'POST' && path === '/vpcs/55677/subnets' && vpc) {
      const child = { id: 942, label: String(body.label), ipv4: String(body.ipv4), linodes: [] };
      vpc.subnets.push(child);
      return child;
    }
    if (method === 'PUT' && path === '/vpcs/55677/subnets/942' && vpc) return Object.assign(vpc.subnets[1], body);
    if (method === 'DELETE' && path === '/vpcs/55677/subnets/942' && vpc) { vpc.subnets.pop(); return {}; }
    if (method === 'GET' && path === '/networking/firewalls/settings') return {
      default_firewall_ids: { linode: 113, vpc_interface: null, public_interface: 187, nodebalancer: null },
    };
    if (method === 'GET' && path.endsWith('/interfaces')) return { interfaces };
    if (method === 'GET' && path.endsWith('/interfaces/73')) return interfaces[0];
    if (method === 'GET' && path.endsWith('/firewalls?page_size=500')) return page([]);
    if (method === 'GET' && path.endsWith('/nodebalancers?page_size=500')) return page([]);
    if (method === 'POST' && path === '/linode/instances/109/interfaces' && vpc) {
      const target = body.vpc as RecordRow;
      expect(target.subnet_id).toEqual(942);
      expect(body.default_route).toEqual({ ipv4: false });
      const link = { id: 798, linode_id: 109, vpc: { ...target, vpc_id: vpc.id }, firewall_id: 817, default_route: { ipv4: false } };
      interfaces.push(link);
      vpc.subnets[1].linodes = [{ id: 109, interfaces: [{ id: link.id }] }];
      return link;
    }
    if (method === 'DELETE' && path === '/linode/instances/109/interfaces/798' && vpc) {
      interfaces.pop();
      vpc.subnets[1].linodes = [];
      return {};
    }
    throw new Error("Unexpected fallback");
  });
  async function current() {
    const response = await GET(request());
    expect(response.status).toBe(200);
    const view = await response.json();
    const item = view.data.networks[0];
    return { key: item.key, revision: item.revision };
  }
  return { db, tables, resources, loans, current, cloud: () => vpc };
}

beforeEach(() => {
  vi.resetAllMocks();
  m.user.mockResolvedValue({ data: { user: { id: owner } } });
  m.rate.mockResolvedValue({ allowed: true });
  m.audit.mockResolvedValue({});
  m.lease.mockResolvedValue({ release: m.release });
});

describe('private networking workspace', () => {
  it('refuses missing sessions, rate limited reads and unknown VMs before provider activity', async () => {
    m.user.mockResolvedValueOnce({ data: { user: null } });
    expect((await GET(request())).status).toBe(401);
    m.rate.mockResolvedValueOnce({ allowed: false });
    expect((await GET(request())).status).toBe(429);
    expect(m.db).not.toHaveBeenCalled();
    fixture();
    expect((await put({ action: 'delete' }, '10')).status).toBe(404);
    expect((await detail(request(), { params: Promise.resolve({ id: '8.0' }) })).status).toBe(400);
    expect(m.provider).not.toHaveBeenCalled();
  });

  it('lists only the owner and hides upstream IDs and policy material', async () => {
    const { tables, resources } = fixture();
    tables.compute_vm_network_allowances.push({ server_id: 9, owner_id: owner, kind: 'vlan', included: true, config: { group: second } });
    resources.push({ server_id: 9, instance_id: 109, owner_id: owner, region, kind: 'vlan', state: 'active',
      meta: { group: second, label: 'internal-tag', ip: '172.27.0.5/24' } });
    const response = await GET(request());
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    const { data } = await response.json();
    expect(data.servers.map((host: { name: string }) => host.name)).toEqual(['vm-8', 'vm-9']);
    expect(data.servers[1].vlan.group).toBe(data.servers[1].vlanGroup);
    expect(JSON.stringify(data)).not.toMatch(/internal-tag|linode|firewall_id|provider_ref|owner_id|7edcc8ad/);
    expect(m.provider).not.toHaveBeenCalled();
  });

  it('requires private action shape, allowance and confirmation before spending a mutation', async () => {
    const { loans } = fixture();
    const create = { action: 'create_vpc', block: 82 };
    for (const patch of [{ acknowledged: false }, { block: 256 }, { subnet_id: 455 }, { label: '../etc' }, { label: 'x' },
      { action: 'allocate', kind: 'public_ipv4' }]) {
      expect((await put({ ...create, ...patch })).status).toBe(400);
    }
    expect((await put({ action: 'allocate', kind: 'public_ipv4' })).status).toBe(400);
    expect((await put({ ...create, name: 'another' })).status).toBe(409);
    loans.length = 0;
    expect((await put(create)).status).toBe(409);
    expect(writes()).toHaveLength(0);
  });

  it('converts a single range, adds a subnet, attaches and safely detaches a second server', async () => {
    const { current, resources, cloud } = fixture();
    expect((await put({ action: 'create_vpc', label: 'project-1', block: 25 })).status).toBe(200);
    const add = { action: 'add_subnet', label: 'data', block: 16 };
    expect((await put({ ...add, ...await current() })).status).toBe(409);
    expect((await put({ action: 'expand_vpc', ...await current() })).status).toBe(200);
    expect((await put({ ...add, ...await current(), block: 25 })).status).toBe(409);
    expect((await put({ ...add, ...await current(), revision: 'stale' })).status).toBe(409);
    expect((await put({ ...add, ...await current() })).status).toBe(200);
    const active = await current();
    const result = await GET(request());
    const { data } = await result.json();
    expect(data.networks[0].pool).toBe('10.89.0.0/16');
    const subnet = data.networks[0].subnets[1].key;
    expect(data.networks[0].subnets[1]).toMatchObject({ label: 'data', cidr: '10.89.16.0/24' });
    expect(JSON.stringify(data)).not.toMatch(/55677|internal-tag|subnet_id|provider_ref/);
    expect((await put({ action: 'attach_vpc', ...active, subnet: second }, '9')).status).toBe(409);
    expect((await put({ action: 'attach_vpc', ...active, subnet }, '9')).status).toBe(200);
    expect(m.lease).toHaveBeenCalledWith(9, 'network');
    expect(m.lease).toHaveBeenCalledWith(8, 'network');
    expect((await put({ action: 'remove_subnet', ...await current(), subnet })).status).toBe(409);
    expect((await put({ action: 'remove', kind: 'vpc', ...await current() })).status).toBe(409);
    expect((await put({ action: 'rename_subnet', label: 'reports', ...await current(), subnet })).status).toBe(200);
    expect((await put({ action: 'rename_vpc', label: 'project-2', ...await current() })).status).toBe(200);
    const link = resources.find(r => r.kind === 'vpc_link')!;
    expect((await put({ action: 'remove', kind: 'vpc_link', key: link.id, revision: link.updated_at }, '9')).status).toBe(200);
    expect((await put({ action: 'remove_subnet', ...await current(), subnet })).status).toBe(200);
    expect((await put({ action: 'remove', kind: 'vpc', ...await current() })).status).toBe(200);
    expect(resources.every(row => row.state === 'removed')).toBe(true);
    expect(cloud()).toBeNull();
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({
      operation: 'compute.network.remove_subnet', success: true,
    }) }));
    expect(writes().every(([, , , opts]) => opts.retry === false)).toBe(true);
  });

  it('projects only safe adapter data and explains a missing modern interface firewall', async () => {
    fixture();
    expect((await put({ action: 'create_vpc', block: 88, pool: true })).status).toBe(200);
    const response = await detail(request(), { params: Promise.resolve({ id: '9' }) });
    expect(response.status).toBe(200);
    const { data } = await response.json();
    expect(data.attachmentIssue).toMatch(/default VPC firewall/);
    expect(data.network).toMatchObject({ serverId: 8, cidr: '10.89.88.0/24' });
    expect(JSON.stringify(data)).not.toMatch(/default_firewall_ids|firewall_id|owner_id|55677|linode_id|provider_ref/);
  });

  it('blocks a link when the managing server changes ownership', async () => {
    const { tables, current } = fixture();
    await put({ action: 'create_vpc', block: 88, pool: true });
    const choice = await current();
    tables.servers[0].owner_id = 'other';
    expect((await put({ action: 'attach_vpc', ...choice }, '9')).status).toBe(404);
    expect(writes()).toHaveLength(1);
  });

  it('checks subnet shape, route ownership, peer membership and unsupported resources', () => {
    const record: Item = { kind: 'vpc', id: key, region, owner_id: owner, instance_id: 108, server_id: 8,
      provider_ref: '31', state: 'active', updated_at: 'rev', meta: { cidr: '10.89.4.0/24', subnet: 18, pool: '10.89.0.0/16' } };
    const subnet = { label: providerLabel(key), id: 18, ipv4: record.meta.cidr, linodes: [] };
    const cloud = { label: providerLabel(key), region, id: 31, ipv4: [{ range: record.meta.pool }], subnets: [subnet] };
    expect(matchVpc(cloud, record, [])).toHaveLength(1);
    for (const patch of [{ label: 'changed' }, { id: 37 }, { ipv4: [{ range: '10.90.0.0/16' }] },
      { region: 'elsewhere' }, { subnets: [subnet, subnet] }, { ipv6: [{}] }]) {
      expect(() => matchVpc({ ...cloud, ...patch }, record, [])).toThrow();
    }
    for (const foreign of [{ label: 'mismatch' }, { linodes: [{ id: 42 }] }, { natgateway: {} }, { databases: [{}] },
      { nodebalancers: [{}] }, { ipv6: [{}] }, { ipv4: '10.88.0.0/24' }]) {
      expect(() => matchVpc({ ...cloud, subnets: [{ ...subnet, ...foreign }] }, record, [])).toThrow();
    }
    const valid = { action: 'attach_vpc', name: 'vm-8', acknowledged: true, key, revision: 'rev', subnet: second };
    expect(networkChange.safeParse(valid).success).toBe(true);
    expect(networkChange.safeParse({ ...valid, firewall_id: -1 }).success).toBe(false);
    expect(networkChange.safeParse({ ...valid, subnet: 18 }).success).toBe(false);
  });

  it('leaves an uncertain subnet write fenced for review and never repeats it', async () => {
    const { current, resources } = fixture();
    expect((await put({ action: 'create_vpc', block: 12, pool: true })).status).toBe(200);
    const previous = m.provider.getMockImplementation()!;
    m.provider.mockImplementation(async (...args) => {
      if (args[0] === 'POST' && args[1].endsWith('/subnets')) throw { code: 'TIMEOUT', retryable: true };
      return previous(...args);
    });
    const change = { action: 'add_subnet', block: 20, label: 'new', ...await current() };
    expect((await put(change)).status).toBe(503);
    expect(resources[0].state).toBe('review');
    expect((await put(change)).status).toBe(409);
    expect(writes().filter(([, path]) => path.endsWith('/subnets'))).toHaveLength(1);
  });

  it('never presents managed load balancers or address-only products as generic removal controls', async () => {
    const { db } = fixture();
    const ctx = {
      db, path: '/linode/instances/108', vm: { status: 'offline' }, server: { region, owner, instance: 108, id: 8, status: 'stopped' },
      grants: { reserved_ipv4: {}, lb_node: {} }, items: [
        { kind: 'lb_node', state: 'active', meta: { managed_lb_id: 234, endpoint: 'private' } },
        { kind: 'ipv6_range', state: 'active', meta: {} },
      ],
    } as unknown as Context;
    const inventory = await networkInventory(ctx);
    expect(inventory.resources).toEqual([]);
    expect(inventory.included).toEqual([]);
    expect(JSON.stringify(inventory)).not.toContain('private');
  });
});
