import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from '@/app/api/services/compute/vms/[id]/firewall/route';

const mocks = vi.hoisted(() => ({
  read: vi.fn(), eq: vi.fn(), user: vi.fn(), lookup: vi.fn(), limit: vi.fn(),
}));
vi.mock('@/lib/services/linode/client', () => ({ LinodeClient: { request: mocks.read } }));
vi.mock('@/lib/cooldown/userbased', () => ({ limitByUser: mocks.limit }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => ({ auth: { getUser: mocks.user } }),
  createWorkerClient: () => ({
    from: () => ({ select: vi.fn().mockReturnThis(), eq: mocks.eq.mockReturnThis(), maybeSingle: mocks.lookup }),
  }),
}));

function request() {
  return GET(new Request('https://example.org'), { params: Promise.resolve({ id: '6' }) });
}

const owner = 'owner:customer';
const vm = { id: 67, type: 'linode', tags: [owner] };
const target = { id: 8911, type: 'linode_interface', parent_entity: vm };
const defaults = { linode: null, nodebalancer: null, public_interface: null, vpc_interface: null };
const policy = {
  id: 7835, status: 'enabled', label: 'secret-title', tags: [owner], entities: [target],
  rules: {
    inbound_policy: 'DROP', outbound_policy: 'ACCEPT', version: 2, effective_rule_count: 12,
    inbound: [{ protocol: 'TCP', action: 'ACCEPT', ports: '443', description: 'internal-note',
      addresses: { ipv4: ['0.0.0.0/0'], ipv6: ['2001:db8::/32', 'pl::vpcs:9123'] } }],
    outbound: [{ ruleset: 1782 }],
  },
};

const page = (data: unknown[]) => ({ page: 1, pages: 1, results: data.length, data });

describe('VM firewall inspection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.user.mockResolvedValue({ data: { user: { id: 'customer' } } });
    mocks.lookup.mockResolvedValue({ data: { provider: 'linode', linode_id: 67 } });
    mocks.limit.mockResolvedValue({ allowed: true });
    mocks.read.mockReset();
  });

  it('verifies owner, session, eligibility and rate limit before provider reads', async () => {
    mocks.user.mockResolvedValueOnce({ data: { user: null } });
    expect((await request()).status).toBe(401);
    mocks.limit.mockResolvedValueOnce({ allowed: false });
    expect((await request()).status).toBe(429);
    mocks.lookup.mockResolvedValueOnce({ data: null }).mockResolvedValueOnce({ data: { provider: 'proxmox' } });
    expect((await request()).status).toBe(404);
    expect((await request()).status).toBe(422);
    expect(mocks.eq.mock.calls.slice(0, 2)).toEqual([['id', 6], ['owner_id', 'customer']]);
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it('projects ordered rule summaries only for verified dedicated attachments', async () => {
    mocks.read.mockResolvedValueOnce(vm).mockResolvedValueOnce(page([policy]))
      .mockResolvedValueOnce({ default_firewall_ids: defaults }).mockResolvedValueOnce(page([{ entity: target }]));
    const response = await request();
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    const { data } = await response.json();
    expect(data).toMatchObject([{
      scope: 'dedicated', status: 'Enabled', inbound: 'Drop', outbound: 'Allow', ruleCount: 12,
      details: { inbound: [{ protocol: 'TCP', action: 'Allow', ports: '443', scope: 'All IPv4 · 1 IPv6 range, IPv6 references' }],
        outbound: [{ kind: 'reference' }] },
    }]);
    expect(JSON.stringify(data)).not.toMatch(/owner|8911|7835|1782|9123|secret-title|internal-note|2001:db8|linode/);
    expect(mocks.read.mock.calls.every(([method]) => method === 'GET')).toBe(true);
  });

  it('redacts shared devices, default policies, unverified ownership and incomplete evidence', async () => {
    for (const [record, settings, devices] of [
      [policy, defaults, page([{ entity: target }, { entity: { type: 'linode', id: 4 } }])],
      [policy, { ...defaults, public_interface: policy.id }, null],
      [{ ...policy, tags: [], label: owner }, defaults, null],
      [{ ...policy, tags: [owner, 'owner:other'] }, defaults, null],
      [policy, {}, null],
      [policy, defaults, { ...page([{ entity: target }]), pages: 2 }],
    ]) {
      mocks.read.mockReset().mockResolvedValueOnce(vm).mockResolvedValueOnce(page([record]))
        .mockResolvedValueOnce({ default_firewall_ids: settings }).mockResolvedValueOnce(devices);
      const { data } = await (await request()).json();
      expect(data[0]).toMatchObject({ status: 'Enabled', details: null });
      expect(JSON.stringify(data)).not.toMatch(/443|owner|linode|secret-title/);
    }
  });

  it('keeps empty inventory distinct from upstream failure, mismatched VM and foreign policies', async () => {
    mocks.read.mockResolvedValueOnce(vm).mockResolvedValueOnce(page([]));
    expect((await (await request()).json()).data).toEqual([]);
    mocks.read.mockResolvedValueOnce({ ...vm, tags: ['owner:other'] });
    expect((await request()).status).toBe(502);
    mocks.read.mockResolvedValueOnce(vm).mockRejectedValueOnce(new Error('provider failure'));
    expect((await request()).status).toBe(502);
    mocks.read.mockResolvedValueOnce(vm).mockResolvedValueOnce(page([{ ...policy, entities: [{ id: 80, type: 'linode' }] }]));
    expect((await request()).status).toBe(502);
  });
});
