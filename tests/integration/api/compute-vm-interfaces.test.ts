import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from '@/app/api/services/compute/vms/[id]/interfaces/route';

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
const vm = { id: 67, tags: ['owner:customer'], interface_generation: 'linode' };

describe('VM interfaces', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.user.mockResolvedValue({ data: { user: { id: 'customer' } } });
    mocks.lookup.mockResolvedValue({ data: { provider: 'linode', linode_id: 67, created_at: '2026-01-01T00:00:00Z' } });
    mocks.limit.mockResolvedValue({ allowed: true });
    mocks.read.mockReset();
  });

  it('checks ownership, support and rate limits before any provider call', async () => {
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

  it('projects real MACs, route eligibility and only this server’s current-lifetime changes', async () => {
    const adapter = { id: 41, firewall_id: 18934, mac_address: '22:00:AA:BB:CC:01', version: 3,
      public: { ipv4: { addresses: [{ address: '192.0.2.10' }], shared: [{ address: '192.0.2.45', linode_id: 17 }] } },
      default_route: { ipv4: true, ipv6: false } };
    const entry = { created: '2026-02-04T08:00:00', version: 3, linode_id: 67, interface_data: JSON.stringify(adapter) };
    mocks.read.mockResolvedValueOnce(vm)
      .mockResolvedValueOnce({ interfaces: [adapter, { id: 90123, vpc: { vpc_id: 74566 } }] })
      .mockResolvedValueOnce({ network_helper: false, default_route: { ipv4_interface_id: 41, ipv6_eligible_interface_ids: [41] } })
      .mockResolvedValueOnce({ data: [entry, { ...entry, linode_id: 17 }, { ...entry, created: '2025-03-02T00:00:00' }] });
    const response = await request();
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    const { data } = await response.json();
    expect(data.groups[0].helper).toBe(false);
    expect(data.groups[0].adapters).toMatchObject([
      { mac: adapter.mac_address, ipv4: 'default', ipv6: 'eligible', kind: 'Public', addresses: ['192.0.2.10'], firewall: true },
      { kind: 'VPC', ipv6: 'ineligible' },
    ]);
    expect(data.history).toMatchObject([{ version: 3, mac: adapter.mac_address, created: '2026-02-04T08:00:00.000Z' }]);
    expect(JSON.stringify(data)).not.toMatch(/18934|90123|74566|192\.0\.2\.45|linode|_id/);
    expect(mocks.read.mock.calls.every(([method, path]) => method === 'GET' && path.includes('/linode/instances/67'))).toBe(true);
  });

  it('keeps profile interfaces separate and does not infer a live route or MAC', async () => {
    mocks.read.mockResolvedValueOnce({ ...vm, interface_generation: 'legacy_config' })
      .mockResolvedValueOnce({ data: [
        { interfaces: [{ purpose: 'vlan', label: 'private-label', ipam_address: '10.0.0.8/24' }], helpers: { network: true } },
        { interfaces: [{ purpose: 'vpc', primary: true, vpc_id: 20 }] },
      ] });
    const { data } = await (await request()).json();
    expect(data.groups[0].adapters[0]).toMatchObject({ kind: 'VLAN', addresses: ['10.0.0.8/24'], mac: null });
    expect(data.groups[1].adapters[0]).toMatchObject({ kind: 'VPC', primary: true, ipv4: 'unknown' });
    expect(data.historySupported).toBe(false);
    expect(JSON.stringify(data)).not.toContain('private-label');
    expect(mocks.read).toHaveBeenCalledTimes(2);
  });

  it('orders history locally without sending the unsupported provider sort header', async () => {
    const entry = { created: '2026-02-01T08:00:00', version: 1, linode_id: 67, interface_data: { public: {} } };
    mocks.read.mockResolvedValueOnce(vm).mockResolvedValueOnce({ interfaces: [] })
      .mockResolvedValueOnce({}).mockResolvedValueOnce({ page: 1, pages: 2, results: 2, data: [entry] })
      .mockResolvedValueOnce({ page: 2, pages: 2, results: 2, data: [
        { ...entry, version: 2, created: '2026-02-04T08:00:00' },
      ] });
    const { data } = await (await request()).json();
    expect(data.history).toMatchObject([{ version: 2, kind: 'Public' }, { version: 1, kind: 'Public' }]);
    const [, path, , options] = mocks.read.mock.calls[3];
    expect(path).toContain('/linode/instances/67/interfaces/history?');
    expect(options).not.toHaveProperty('headers');
    expect(mocks.read.mock.calls[4][1]).toBe(path + '&page=2');
  });

  it('keeps verified inventory available when version history is incomplete', async () => {
    mocks.read.mockResolvedValueOnce(vm).mockResolvedValueOnce({ interfaces: [] })
      .mockResolvedValueOnce({}).mockResolvedValueOnce({ page: 1, pages: 2, results: 2, data: [] })
      .mockResolvedValueOnce({ page: 2, pages: 3, results: 3, data: [] });
    const { data } = await (await request()).json();
    expect(data.mode).toBe('instance');
    expect(data.history).toBeNull();
  });

  it('distinguishes empty inventory, partial failures and unreported interface generations', async () => {
    mocks.read.mockResolvedValueOnce(vm).mockResolvedValueOnce({ interfaces: [] })
      .mockRejectedValueOnce(new Error()).mockRejectedValueOnce(new Error());
    const { data } = await (await request()).json();
    expect(data.groups[0]).toEqual({ helper: null, adapters: [], profile: null });
    expect(data.history).toBeNull();
    expect(data.historySupported).toBe(true);
    mocks.read.mockResolvedValueOnce({ id: vm.id });
    expect((await (await request()).json()).data.mode).toBe('unsupported');
  });

  it('fails closed for conflicting owners, malformed provider replies and foreign rows', async () => {
    mocks.read.mockResolvedValueOnce({ ...vm, tags: ['owner:other'] });
    expect((await request()).status).toBe(502);
    expect(mocks.read).toHaveBeenCalledOnce();
    for (const payload of [{}, { interfaces: [{ linode_id: 18 }] }]) {
      mocks.read.mockResolvedValueOnce(vm).mockResolvedValueOnce(payload)
        .mockResolvedValueOnce({}).mockResolvedValueOnce({ data: [] });
      expect((await request()).status).toBe(502);
    }
  });
});
