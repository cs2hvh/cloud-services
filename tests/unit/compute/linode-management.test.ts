import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@/lib/services/compute/mutation-lock', async (original) => ({
  ...await original<typeof import('@/lib/services/compute/mutation-lock')>(),
  acquireVmMutation: async () => ({ token: 'test', release: async () => {} }),
}));
import {
  getInstanceActivity, getNetworkPolicies, getSettings, getTransfer,
  settingsChange, updateSettings,
} from '@/lib/services/compute/providers/linode/management';
import { manageVM } from '@/lib/services/compute/providers/linode/management-handler';

const mocks = vi.hoisted(() => ({
  get: vi.fn(), put: vi.fn(), log: vi.fn(), single: vi.fn(), eq: vi.fn(),
}));
vi.mock('@/lib/audit', () => ({ AuditLogService: { create: mocks.log } }));
vi.mock('@/lib/services/linode/client', () => ({
  LinodeClient: { get: mocks.get, put: mocks.put },
}));
vi.mock('@/lib/supabase/server', () => ({
  createWorkerClient: () => ({
    from: () => ({ select: vi.fn().mockReturnThis(), eq: mocks.eq.mockReturnThis(), maybeSingle: mocks.single }),
  }),
}));

const vm = { id: 3, tags: ['panel', 'owner:internal', 'customer:old'], backups: { enabled: true } };
const server = { linode_id: 3, provider: 'linode', status: 'running', created_at: '2026-01-01T01:00:00Z' };
const request = (query = '', change?: unknown) => manageVM(
  new Request('https://example.org/management' + query, change ? { method: 'PATCH', body: JSON.stringify(change) } : {}),
  'owner', 12,
);

describe('instance management', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.log.mockResolvedValue(null);
    mocks.single.mockResolvedValue({ data: server });
    mocks.put.mockResolvedValue(vm);
  });

  it('preserves reserved labels and only exposes customer tags', async () => {
    mocks.get.mockResolvedValue(vm);
    expect((await getSettings(3)).tags).toEqual(['old']);
    await updateSettings(3, { action: 'tags', tags: ['Prod', 'prod'] });
    expect(mocks.put).toHaveBeenCalledWith('/linode/instances/3', { tags: ['panel', 'owner:internal', 'customer:prod'] });
    expect(settingsChange.safeParse({ action: 'tags', tags: ['owner:foo'] }).success).toBe(false);
  });

  it('checks the backup entitlement before writing a schedule and validates times', async () => {
    mocks.get.mockResolvedValueOnce({ id: 3, backups: { enabled: false } }).mockResolvedValueOnce(vm);
    const change = { action: 'schedule', day: 'Saturday', window: 'W8' } as const;
    await expect(updateSettings(3, change)).rejects.toThrow(/Enable backups/);
    expect(mocks.put).not.toHaveBeenCalled();
    await updateSettings(3, change);
    expect(mocks.put).toHaveBeenCalledWith('/linode/instances/3', { backups: { schedule: { day: 'Saturday', window: 'W8' } } });
    expect(settingsChange.safeParse({ ...change, window: 'W25' }).success).toBe(false);
  });

  it('accepts reverse DNS changes only on current public addresses', async () => {
    mocks.get.mockResolvedValue({ ipv4: { public: [{ address: '203.0.113.1' }], private: [{address: '10.0.0.3'}] } });
    const change = { action: 'reverse_dns', address: '10.0.0.3', hostname: 'web.example.org' } as const;
    await expect(updateSettings(3, change)).rejects.toThrow(/currently assigned/);
    expect(mocks.put).not.toHaveBeenCalled();
    const inventory = { ipv4: { public: [{address:'203.0.113.1'}] } };
    mocks.get.mockResolvedValueOnce(inventory).mockResolvedValueOnce({address:'203.0.113.1',public:true,linode_id:9});
    await expect(updateSettings(3,{...change,address:'203.0.113.1'})).rejects.toThrow(/assignment changed/);
    expect(mocks.put).not.toHaveBeenCalled();
    mocks.get.mockResolvedValueOnce(inventory).mockResolvedValueOnce({address:'203.0.113.1',public:true,linode_id:3});
    await updateSettings(3, {...change, address: '203.0.113.1'});
    expect(mocks.put).toHaveBeenCalledWith('/linode/instances/3/ips/203.0.113.1', { rdns: 'web.example.org' });
  });

  it('maps regional transfer events and preserves their progress and completion states', async () => {
    const event = { entity: { type: 'linode', id: 3 }, action: 'linode_migrate_datacenter' };
    mocks.get.mockResolvedValueOnce({ data: [
      { ...event, created: '2026-01-02T13:15:00', status: 'completed', percent_complete: 100 },
      { ...event, created: '2026-01-02T13:14:00', status: 'in_progress', percent_complete: 91 },
      { ...event, created: '2026-01-02T13:13:00', action: 'linode_migrate_datacenter_create', status: 'notification' },
    ] });
    expect(await getInstanceActivity(3, server.created_at)).toMatchObject([
      { action: 'Region migration', status: 'completed', progress: 100 },
      { action: 'Region migration', status: 'in_progress', progress: 91 },
      { action: 'Region migration requested', status: 'notification' },
    ]);
  });

  it('strips account metadata, unrelated events and events before creation', async () => {
    const event = { action: 'linode_reboot', status: 'finished', created: '2026-01-01T12:00:00', username: 'operator', entity: { type: 'linode', id: 3 } };
    mocks.get.mockResolvedValueOnce({ data: [
      event, { ...event, entity: { type: 'linode', id: 70 } }, { ...event, created: '2025-02-03T01:00:00' },
      { ...event, entity: { type: 'volume', id: 3 } },
    ] });
    expect(await getInstanceActivity(3, server.created_at)).toEqual([
      { action: 'Restart', status: 'finished', created: '2026-01-01T12:00:00Z', progress: null, duration: null },
    ]);
    mocks.get.mockResolvedValueOnce({ data: [{ entities: ['unrelated'], status: 'enabled',
      rules: { inbound_policy: 'DROP', outbound_policy: 'ACCEPT', effective_rule_count: 3 } }] });
    expect(await getNetworkPolicies(3)).toEqual([{ enabled: true, inbound: 'Drop', outbound: 'Allow', rule_count: 3 }]);
  });

  it('limits historical transfer requests to the server lifetime and verifies totals', async () => {
    expect((await request('?view=transfer&month=2024-04')).status).toBe(400);
    expect((await request('?view=transfer&month=2026-18')).status).toBe(400);
    expect(mocks.get).not.toHaveBeenCalled();
    mocks.get.mockResolvedValueOnce({bytes_in: 0, bytes_out: 120, bytes_total: 120});
    expect(await getTransfer(3, '2026-01')).toEqual({month:'2026-01',bytes_in:0,bytes_out:120,bytes_total:120});
    expect(mocks.get).toHaveBeenCalledWith('/linode/instances/3/transfer/2026/1');
  });

  it('checks ownership and eligibility before forwarding changes and logs confirmed actions', async () => {
    const change = { action: 'watchdog', enabled: true };
    mocks.single.mockResolvedValueOnce({ data: null }).mockResolvedValueOnce({ data: {...server, status:'suspended'} });
    expect((await request('',change)).status).toBe(404);
    expect((await request('',change)).status).toBe(409);
    expect((await request('',{...change, id: 9})).status).toBe(400);
    expect(mocks.eq).toHaveBeenCalledWith('owner_id','owner');
    expect(mocks.put).not.toHaveBeenCalled();
    mocks.get.mockResolvedValue(vm);
    expect((await request('',change)).status).toBe(200);
    expect(mocks.put).toHaveBeenCalledWith('/linode/instances/3', {watchdog_enabled:true});
    expect(mocks.log).toHaveBeenCalledWith(expect.objectContaining({ service_id: '12', user_id: 'owner' }));
  });
});
