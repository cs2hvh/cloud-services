import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import * as dashboard from '@/app/api/services/compute/vms/[id]/storage/route';
import * as api from '@/app/api/v1/compute/instances/[instanceId]/storage/route';
import { VmLockError } from '@/lib/services/compute/mutation-lock';

const mocks = vi.hoisted(() => ({
  provider: vi.fn(), load: vi.fn(), session: vi.fn(), audit: vi.fn(), after: vi.fn(), update: vi.fn(),
  lock: vi.fn(), release: vi.fn(), poll: vi.fn(), rpc: vi.fn(), allowance: vi.fn(), list: vi.fn(),
  volumeWrite: vi.fn(), volumeResult: vi.fn(),
}));
vi.mock('next/server', async importOriginal => ({
  ...await importOriginal<typeof import('next/server')>(), after: mocks.after,
}));
vi.mock('@/lib/services/linode/client', () => ({ LinodeClient: { request: mocks.provider } }));
vi.mock('@/lib/services/compute/providers/linode/lifecycle', () => ({ pollLinodeInstance: mocks.poll }));
vi.mock('@/lib/audit', () => ({ AuditLogService: { create: mocks.audit } }));
vi.mock('@/lib/services/compute/mutation-lock', () => ({
  acquireVmMutation: mocks.lock,
  VmLockError: class extends Error {
    constructor(public status: number, message: string) { super(message); }
  },
}));
vi.mock('@/lib/api-auth', () => ({
  authenticateApiRequest: () => ({ authenticated: true, userId: 'me', type: 'pat' }),
  getRateLimitConfig: () => ({ limit: 10, windowMs: 60000 }),
}));
vi.mock('@/lib/cooldown/userbased', () => ({ limitByUser: () => ({ allowed: true }) }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => ({ auth: { getUser: mocks.session } }),
  createWorkerClient: () => ({
    rpc: mocks.rpc,
    from: (table: string) => table === 'compute_volume_allowances'
      ? { select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), maybeSingle: mocks.allowance }
      : table === 'compute_volumes' ? {
        select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), neq: vi.fn().mockReturnThis(), is: vi.fn().mockReturnThis(),
        order: mocks.list, update: mocks.volumeWrite, maybeSingle: mocks.volumeResult,
      } : ({
      select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(),
      maybeSingle: mocks.load, update: mocks.update,
    }),
  }),
}));

const row = { id: 8, provider: 'linode', owner_id: 'me', linode_id: 75, status: 'stopped', location: 'us-east' };
const action = { action: 'disk.clone', disk_id: 10, confirm: true };
function request(body?: object) {
  return new NextRequest('https://example.org/storage', body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  } : {});
}
const ctx = { params: Promise.resolve({ id: '8' }) };
const v1ctx = { params: Promise.resolve({ instanceId: '8' }) };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.session.mockResolvedValue({ data: { user: { id: 'me' } } });
  mocks.load.mockResolvedValue({ data: row });
  mocks.update.mockReturnThis();
  mocks.audit.mockResolvedValue({ success: true });
  mocks.lock.mockResolvedValue({ token: 'lease', release: mocks.release });
  mocks.allowance.mockResolvedValue({ data: null });
  mocks.list.mockResolvedValue({ data: [] });
  mocks.volumeWrite.mockReturnThis();
  mocks.volumeResult.mockResolvedValue({ data: { id: 'volume' } });
  mocks.provider.mockImplementation(async (method: string, path: string) => {
    if (method !== 'GET') return { account: 'PRIVATE' };
    const page = (data: object[]) => ({ page: 1, pages: 1, results: data.length, data });
    if (path.includes('/disks?')) return page([{ id: 10, label: 'System', size: 1000, filesystem: 'ext4', status: 'ready' }]);
    if (path.includes('/configs?')) return page([{
      id: 12, label: 'Default', root_device: '/dev/sda', run_level: 'default', kernel: 'linode/grub2',
      interfaces: [], devices: { sda: { disk_id: 10 } }, comments: 'PRIVATE',
    }]);
    if (path.includes('/volumes?')) return page([]);
    return {
      id: 75, tags: ['owner:me'], region: 'us-east', specs: { disk: 10000 },
      interface_generation: 'legacy_config', status: 'offline',
    };
  });
});

describe('storage routes', () => {
  it('checks session, scope, provider and IDs before any provider request', async () => {
    mocks.session.mockResolvedValueOnce({ data: { user: null } });
    expect((await dashboard.GET(request(), ctx)).status).toBe(401);
    mocks.load.mockResolvedValueOnce({ data: { ...row, owner_id: 'someone-else' } });
    expect((await api.POST(request(action), v1ctx)).status).toBe(403);
    mocks.load.mockResolvedValueOnce({ data: null });
    expect((await dashboard.POST(request(action), ctx)).status).toBe(404);
    mocks.load.mockResolvedValueOnce({ data: { ...row, provider: 'proxmox' } });
    expect((await api.GET(request(), v1ctx)).status).toBe(422);
    expect((await api.GET(request(), { params: Promise.resolve({ instanceId: '99999999999999999' }) })).status).toBe(400);
    expect((await dashboard.POST(request({ ...action, confirm: false }), ctx)).status).toBe(400);
    expect(mocks.provider).not.toHaveBeenCalled();
  });

  it('returns safe private inventory through both route families', async () => {
    for (const res of [await dashboard.GET(request(), ctx), await api.GET(request(), v1ctx)]) {
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toContain('no-store');
      const body = await res.json();
      expect(body.data.disks[0].label).toBe('System');
      expect(JSON.stringify(body)).not.toMatch(/PRIVATE|linode_id|owner:me/);
    }
  });

  it('serializes changes and audits the accepted request without exposing raw responses', async () => {
    mocks.lock.mockRejectedValueOnce(new VmLockError(409, 'Busy'));
    expect((await api.POST(request(action), v1ctx)).status).toBe(409);
    expect(mocks.provider).not.toHaveBeenCalled();
    const res = await dashboard.POST(request(action), ctx);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, data: { action: 'disk.clone', status: 'accepted' } });
    expect(mocks.lock).toHaveBeenCalledWith(8, 'storage.disk.clone');
    expect(mocks.release).not.toHaveBeenCalled();
    expect(mocks.provider).toHaveBeenCalledWith('POST', '/linode/instances/75/disks/10/clone', {}, expect.objectContaining({ retry: false }));
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({
      service_type: 'compute', user_id: 'me', metadata: expect.objectContaining({ operation: 'storage.disk.clone', outcome: 'accepted' }),
    }));
  });

  it('only records running after observing a successful profile boot', async () => {
    const boot = { action: 'profile.boot', profile_id: 12, confirm: true };
    mocks.poll.mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: true, instance: { id: 75, status: 'running' } });
    expect((await api.POST(request(boot), v1ctx)).status).toBe(202);
    await mocks.after.mock.calls[0][0]();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.release).not.toHaveBeenCalled();
    expect((await dashboard.POST(request(boot), ctx)).status).toBe(202);
    await mocks.after.mock.calls[1][0]();
    expect(mocks.update).toHaveBeenCalledWith({ status: 'running' });
    expect(mocks.release).toHaveBeenCalledOnce();
  });

  it('submits a distinct recovery boot and confirms only observed power on the same VM', async () => {
    const rescue = { action: 'rescue.boot', disk_ids: [10], confirm: true, console_acknowledged: true };
    mocks.load.mockResolvedValueOnce({ data: { ...row, status: 'running' } });
    expect((await api.POST(request(rescue), v1ctx)).status).toBe(409);
    expect(mocks.provider).not.toHaveBeenCalled();
    expect((await api.POST(request({ ...rescue, disk_ids: [999] }), v1ctx)).status).toBe(404);
    expect(mocks.after).not.toHaveBeenCalled();
    mocks.poll.mockResolvedValueOnce({ ok: true, instance: { id: 74, status: 'running' } })
      .mockResolvedValueOnce({ ok: true, instance: { id: 75, status: 'booting' } })
      .mockResolvedValueOnce({ ok: true, instance: { id: 75, status: 'running' } });
    for (let i = 0; i < 3; i++) {
      const res = i === 0 ? await dashboard.POST(request(rescue), ctx) : await api.POST(request(rescue), v1ctx);
      expect(res.status).toBe(202);
      expect((await res.json()).data).toEqual({ action: 'rescue.boot', status: 'accepted' });
      expect(mocks.provider).toHaveBeenLastCalledWith('POST', '/linode/instances/75/rescue',
        { devices: { sda: { disk_id: 10 } } }, expect.objectContaining({ retry: false }));
      await mocks.after.mock.calls[i][0]();
      expect(mocks.update).toHaveBeenCalledTimes(i === 2 ? 1 : 0);
    }
    expect(mocks.update).toHaveBeenCalledWith({ status: 'running' });
    expect(mocks.audit).toHaveBeenLastCalledWith(expect.objectContaining({
      metadata: { operation: 'storage.rescue.boot', disk_ids: [10], outcome: 'power_running' },
    }));
  });

  it('returns a neutral message for an ambiguous provider failure', async () => {
    const provider = mocks.provider.getMockImplementation()!;
    mocks.provider.mockImplementation(async (method: string, path: string) => {
      if (method === 'POST') throw { code: 'TIMEOUT', message: 'PRIVATE' };
      return provider(method, path);
    });
    const res = await api.POST(request(action), v1ctx);
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain('PRIVATE');
    expect(mocks.provider.mock.calls.filter(([method]) => method === 'POST')).toHaveLength(1);
    expect(mocks.release).not.toHaveBeenCalled();
  });
});

describe('owned disk details, secrets and volume lifecycle', () => {
  const uuid = '4a814c64-90d7-4290-b767-044510ce9ba8';
  const own = {
    id: uuid, owner_id: 'me', label: 'Data', provider_volume_id: 333, size_gb: 20,
    server_id: null, region: 'us-east', state: 'detached',
  };
  const volume = {
    id: 333, size: 20, label: 'vol-' + uuid.replaceAll('-', '').slice(0, 28), region: 'us-east', status: 'active',
    linode_id: null, tags: ['owner:me', 'volume:' + uuid],
  };
  const create = { action: 'volume.create', label: 'Data', size_gb: 20, platform_funded: true, confirm: true };
  const attach = { action: 'volume.attach', profile_id: 12, volume_id: uuid, confirm: true };
  const detach = { action: 'volume.detach', volume_id: uuid, expected_label: 'Data', confirm: true };
  const remove = { ...detach, action: 'volume.delete' };
  const funded = { data: { platform_funded: true, max_gb: 30, max_volumes: 2 } };
  const providerWrites = () => mocks.provider.mock.calls.filter(([method]) => method !== 'GET');

  it('requires a detached managed volume, matching label and explicit confirmation before deletion', async () => {
    const base = mocks.provider.getMockImplementation()!;
    const managed = { ...volume, tags: ['panel', ...volume.tags] };
    let observed: object = managed;
    mocks.provider.mockImplementation((method: string, path: string) => path === '/volumes/333' ? observed : base(method, path));
    expect((await api.POST(request({ ...remove, confirm: false }), v1ctx)).status).toBe(400);
    expect((await api.POST(request(remove), v1ctx)).status).toBe(404);
    mocks.list.mockResolvedValue({ data: [{ ...own, server_id: 8, state: 'attached' }] });
    expect((await api.POST(request(remove), v1ctx)).status).toBe(409);
    mocks.list.mockResolvedValue({ data: [own] });
    expect((await dashboard.POST(request({ ...remove, expected_label: 'data' }), ctx)).status).toBe(409);
    for (const mismatch of [
      { linode_id: 75 }, { linode_id: 99 }, { status: 'resizing' }, { locks: ['cannot_delete'] },
      { tags: volume.tags }, { tags: [...managed.tags, 'owner:other'] }, { shared: true }, { id: 123 },
    ]) {
      observed = { ...managed, ...mismatch };
      expect((await api.POST(request(remove), v1ctx)).status).toBe(409);
    }
    observed = managed;
    mocks.volumeResult.mockResolvedValueOnce({ data: null });
    expect((await api.POST(request(remove), v1ctx)).status).toBe(409);
    expect(providerWrites()).toHaveLength(0);
  });

  it('claims the volume before a single delete and waits for independently verified absence', async () => {
    const base = mocks.provider.getMockImplementation()!;
    let removed = false;
    mocks.list.mockResolvedValue({ data: [own] });
    mocks.provider.mockImplementation((method: string, path: string) => {
      if (method === 'DELETE') { removed = true; return {}; }
      if (path === '/volumes/333') {
        if (removed) throw { status: 404, code: 'NOT_FOUND' };
        return { ...volume, tags: ['panel', ...volume.tags] };
      }
      if (path === '/volumes') return { page: 1, pages: 1, data: [], results: 0 };
      return base(method, path);
    });
    const res = await api.POST(request(remove), v1ctx);
    expect(res.status).toBe(202);
    expect((await res.json()).data).toEqual({ action: 'volume.delete', status: 'accepted', volume_id: uuid });
    expect(mocks.volumeWrite).toHaveBeenCalledTimes(1);
    expect(mocks.volumeWrite).toHaveBeenCalledWith(expect.objectContaining({
      state: 'deleting', pending_action: 'delete', server_id: 8, provider_volume_id: 333, lease_token: 'lease',
    }));
    expect(mocks.volumeWrite.mock.invocationCallOrder[0]).toBeLessThan(mocks.provider.mock.invocationCallOrder.at(-1)!);
    expect(providerWrites()).toEqual([['DELETE', '/volumes/333', undefined, expect.objectContaining({ retry: false })]]);
    expect(mocks.release).not.toHaveBeenCalled();
    await mocks.after.mock.calls[0][0]();
    expect(mocks.volumeWrite).toHaveBeenLastCalledWith(expect.objectContaining({
      state: 'deleted', server_id: null, provider_volume_id: 333, lease_token: null,
    }));
    expect(mocks.release).toHaveBeenCalledOnce();
  });

  it('keeps the deletion claim after a lost reply and never refunds quota on an ambiguous response', async () => {
    const base = mocks.provider.getMockImplementation()!;
    mocks.list.mockResolvedValue({ data: [own] });
    mocks.provider.mockImplementation((method: string, path: string) => {
      if (method === 'DELETE') throw { code: 'TIMEOUT' };
      if (path === '/volumes/333') return { ...volume, tags: ['panel', ...volume.tags] };
      return base(method, path);
    });
    expect((await dashboard.POST(request(remove), ctx)).status).toBe(502);
    expect(mocks.volumeWrite).toHaveBeenLastCalledWith(expect.objectContaining({
      state: 'review', pending_action: 'delete', server_id: 8, lease_token: 'lease',
    }));
    expect(mocks.release).not.toHaveBeenCalled();
    expect(providerWrites()).toHaveLength(1);
  });

  it('exposes scoped detail reads, omitting provider metadata and rejecting foreign IDs', async () => {
    const base = mocks.provider.getMockImplementation()!;
    mocks.provider.mockImplementation(async (method: string, path: string) => {
      if (path.endsWith('/disks/10')) return { id: 10, created: '2026-04-01T00:00:00', comments: 'PRIVATE' };
      if (path.endsWith('/configs/12')) return { id: 12, comments: 'PRIVATE' };
      return base(method, path);
    });
    const req = (query: string) => new NextRequest('https://example.org/storage?' + query);
    const disk = await (await api.GET(req('disk_id=10'), v1ctx)).json();
    expect(disk.data.disk.id).toBe(10);
    expect(disk.data.created_at).toBe('2026-04-01T00:00:00.000Z');
    const profile = await (await dashboard.GET(req('profile_id=12'), ctx)).json();
    expect(profile.data.disks[0].label).toBe('System');
    expect(JSON.stringify([disk, profile])).not.toMatch(/PRIVATE|linode_id/);
    expect((await api.GET(req('disk_id=99'), v1ctx)).status).toBe(404);
    expect((await api.GET(req('disk_id=10&profile_id=12'), v1ctx)).status).toBe(400);
    expect(mocks.provider.mock.calls.some(([,path]) => path.endsWith('/disks/99'))).toBe(false);
  });

  it('never returns or audits a password, including when the provider declines it', async () => {
    const cmd = { action: 'disk.password', password: 'Test-only-value-9!', disk_id: 10, confirm: true };
    const base = mocks.provider.getMockImplementation()!;
    mocks.provider.mockImplementation((method: string, path: string) => {
      if (method === 'POST') throw { code: 'INVALID', message: cmd.password };
      return base(method, path);
    });
    const res = await dashboard.POST(request(cmd), ctx);
    expect(res.status).toBe(409);
    expect(await res.text()).not.toContain(cmd.password);
    expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain(cmd.password);
    expect(providerWrites()[0].slice(0,3)).toEqual(['POST', '/linode/instances/75/disks/10/password', { password: cmd.password }]);
    expect(mocks.release).toHaveBeenCalledOnce();
  });

  it('fails closed without allowance, quota or a successful atomic reservation', async () => {
    expect((await api.POST(request(create), v1ctx)).status).toBe(409);
    expect(mocks.rpc).not.toHaveBeenCalled();
    mocks.allowance.mockResolvedValue(funded);
    mocks.list.mockResolvedValueOnce({ data: [own] });
    expect((await api.POST(request(create), v1ctx)).status).toBe(409);
    expect(mocks.rpc).not.toHaveBeenCalled();
    mocks.rpc.mockResolvedValueOnce({ data: null });
    expect((await dashboard.POST(request(create), ctx)).status).toBe(409);
    expect(providerWrites()).toEqual([]);
    expect(mocks.release).toHaveBeenCalledTimes(3);
  });

  it('rechecks ownership after acquiring the lease and handles lock outages before writes', async () => {
    mocks.lock.mockRejectedValueOnce(new VmLockError(503, 'Unavailable'));
    expect((await api.POST(request(create), v1ctx)).status).toBe(503);
    mocks.load.mockResolvedValueOnce({ data: row }).mockResolvedValueOnce({ data: { ...row, owner_id: 'new' } });
    expect((await dashboard.POST(request(action), ctx)).status).toBe(409);
    expect(mocks.release).toHaveBeenCalledTimes(1);
    expect(mocks.provider).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('checks disk readiness before releasing a lease on a confirmed grow', async () => {
    const base = mocks.provider.getMockImplementation()!;
    mocks.provider.mockImplementation(async (method: string, path: string) => path.endsWith('/disks/10')
      ? { id: 10, status: 'ready', size: 2000 } : base(method, path));
    expect((await api.POST(request({ action: 'disk.grow', disk_id: 10, size_mb: 2000, confirm: true }), v1ctx)).status).toBe(202);
    expect(mocks.release).not.toHaveBeenCalled();
    await mocks.after.mock.calls[0][0]();
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it('releases quota and the lease when a provider explicitly refuses a new volume', async () => {
    mocks.allowance.mockResolvedValue(funded);
    mocks.rpc.mockResolvedValue({ data: uuid });
    const base = mocks.provider.getMockImplementation()!;
    mocks.provider.mockImplementation((method: string, path: string) => {
      if (path === '/volumes') throw { status: 400, message: 'PRIVATE' };
      return base(method, path);
    });
    const res = await dashboard.POST(request(create), ctx);
    expect(res.status).toBe(409);
    expect(await res.text()).not.toContain('PRIVATE');
    expect(mocks.volumeWrite).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'failed', server_id: null }));
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });

  it('lists local volume IDs only and refuses detachment from another VM', async () => {
    mocks.list.mockResolvedValue({ data: [{ ...own, state: 'attached', server_id: 22 }] });
    const res = await api.GET(new NextRequest('https://example.org/storage?view=volumes'), v1ctx);
    expect(res.status).toBe(200);
    const inventory = await res.json();
    expect(inventory.data.items).toEqual([{ id: uuid, label: 'Data', state: 'other_server', size_gb: 20 }]);
    expect(JSON.stringify(inventory)).not.toMatch(/provider_volume_id|server_id|owner_id/);
    expect((await api.POST(request(detach), v1ctx)).status).toBe(409);
    expect(providerWrites()).toHaveLength(0);
  });

  it('reserves before billing the platform and confirms the returned volume before clearing its association', async () => {
    mocks.allowance.mockResolvedValue(funded);
    mocks.rpc.mockResolvedValue({ data: uuid });
    const base = mocks.provider.getMockImplementation()!;
    mocks.provider.mockImplementation((method: string, path: string) => {
      if (path.startsWith('/volumes')) return volume;
      return base(method, path);
    });
    const res = await api.POST(request(create), v1ctx);
    expect(res.status).toBe(202);
    expect((await res.json()).data.volume_id).toBe(uuid);
    expect(mocks.rpc).toHaveBeenCalledWith('reserve_compute_volume', expect.objectContaining({
      p_owner_id: 'me', p_server_id: 8, p_region: 'us-east', p_size_gb: 20, p_token: 'lease',
    }));
    expect(mocks.rpc.mock.invocationCallOrder[0]).toBeLessThan(mocks.provider.mock.invocationCallOrder.at(-1)!);
    expect(providerWrites()).toHaveLength(1);
    expect(providerWrites()[0][2]).toEqual({ label: volume.label, tags: ['panel', ...volume.tags], size: 20, region: 'us-east' });
    expect(mocks.volumeWrite).toHaveBeenCalledWith(expect.objectContaining({ server_id: 8, state: 'creating', provider_volume_id: 333 }));
    expect(mocks.release).not.toHaveBeenCalled();
    await mocks.after.mock.calls[0][0]();
    expect(mocks.volumeWrite).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'detached', server_id: null }));
    expect(mocks.release).toHaveBeenCalledOnce();
  });

  it('keeps uncertain paid creates reserved and never automatically retries', async () => {
    mocks.allowance.mockResolvedValue(funded);
    mocks.rpc.mockResolvedValue({ data: uuid });
    const base = mocks.provider.getMockImplementation()!;
    mocks.provider.mockImplementation((method: string, path: string) => {
      if (path === '/volumes') throw { code: 'TIMEOUT' };
      return base(method, path);
    });
    expect((await api.POST(request(create), v1ctx)).status).toBe(502);
    expect(mocks.volumeWrite).toHaveBeenLastCalledWith(expect.objectContaining({ server_id: 8, state: 'review' }));
    expect(providerWrites()).toHaveLength(1);
    expect(mocks.release).not.toHaveBeenCalled();
  });

  it('refuses arbitrary, cross-region, mismatched and concurrently claimed volumes', async () => {
    const base = mocks.provider.getMockImplementation()!;
    let observed = { ...volume, tags: ['owner:someone-else'] };
    mocks.provider.mockImplementation((method: string, path: string) => path === '/volumes/333' ? observed : base(method, path));
    expect((await api.POST(request(attach), v1ctx)).status).toBe(404);
    expect(mocks.provider.mock.calls.some(([,path]) => path === '/volumes/333')).toBe(false);
    mocks.list.mockResolvedValue({ data: [own] });
    expect((await api.POST(request(attach), v1ctx)).status).toBe(409);
    observed = { ...volume, region: 'eu-west' };
    expect((await api.POST(request(attach), v1ctx)).status).toBe(409);
    observed = volume;
    mocks.volumeResult.mockResolvedValueOnce({ data: null });
    expect((await api.POST(request(attach), v1ctx)).status).toBe(409);
    expect(providerWrites()).toHaveLength(0);
  });

  it('attaches to the verified local profile and detaches only the matching VM volume', async () => {
    const base = mocks.provider.getMockImplementation()!;
    let linked = false;
    mocks.provider.mockImplementation((method: string, path: string) => {
      const current = { ...volume, linode_id: linked ? 75 : null };
      if (path === '/volumes/333') return current;
      if (path.includes('/volumes?') && linked) return { data: [current], page: 1, pages: 1, results: 1 };
      if (path.endsWith('/configs/12')) return { id: 12, devices: { sdb: { volume_id: 333 } } };
      return base(method, path);
    });
    mocks.list.mockResolvedValue({ data: [own] });
    expect((await api.POST(request(attach), v1ctx)).status).toBe(202);
    expect(providerWrites()[0].slice(0,3)).toEqual(['POST', '/volumes/333/attach', { linode_id: 75, config_id: 12 }]);
    linked = true;
    await mocks.after.mock.calls[0][0]();
    expect(mocks.volumeWrite).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'attached', server_id: 8 }));
    mocks.list.mockResolvedValue({ data: [{ ...own, state: 'attached', server_id: 8 }] });
    expect((await dashboard.POST(request(detach), ctx)).status).toBe(202);
    expect(providerWrites()[1].slice(0,3)).toEqual(['POST', '/volumes/333/detach', {}]);
    linked = false;
    await mocks.after.mock.calls[1][0]();
    expect(mocks.volumeWrite).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'detached', server_id: null }));
    expect(mocks.release).toHaveBeenCalledTimes(2);
  });
});
