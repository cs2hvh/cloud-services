import { beforeEach, describe, expect, it, vi } from 'vitest';
import { providerLabel } from '@/lib/services/compute/providers/linode/storage-ledger';
import { reconcileStorageVolumes } from '@/lib/services/compute/providers/linode/storage-reconcile';

const mocks = vi.hoisted(() => ({
  provider: vi.fn(), release: vi.fn(), update: vi.fn(), queue: vi.fn(), vm: vi.fn(), finish: vi.fn(),
}));
vi.mock('@/lib/services/linode/client', () => ({ LinodeClient: { request: mocks.provider } }));
vi.mock('@/lib/services/compute/mutation-lock', () => ({ releaseVmMutation: mocks.release }));
vi.mock('@/lib/supabase/server', () => ({
  createWorkerClient: () => ({
    from: (table: string) => ({
      select: vi.fn().mockReturnThis(), in: vi.fn().mockReturnThis(), order: vi.fn().mockReturnThis(),
      lt: vi.fn().mockReturnThis(), limit: mocks.queue, update: mocks.update,
      eq: vi.fn().mockReturnThis(), is: vi.fn().mockReturnThis(),
      maybeSingle: table === 'servers' ? mocks.vm : mocks.finish,
    }),
  }),
}));

const id = 'c4c4f341-c314-4d8d-8815-c927eb5b33b7';
const lease = '85ef9ce7-4a17-47bf-9291-48d4b3ca8909';
const row = {
  id, lease_token: lease, pending_action: 'delete', state: 'deleting', server_id: 8,
  provider_volume_id: 333, owner_id: 'me', region: 'us-east', label: 'Archive', size_gb: 20,
  updated_at: '2020-01-01T00:00:00Z',
};
const vm = { id: 8, owner_id: 'me', provider: 'linode', linode_id: 75, location: 'us-east', status: 'stopped' };
const volume = {
  id: 333, label: providerLabel(id), size: 20, region: 'us-east', status: 'active',
  tags: ['panel', 'owner:me', `volume:${id}`], linode_id: null,
};
const page = (data: unknown[]) => ({ data, page: 1, pages: 1, results: data.length });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.queue.mockResolvedValue({ data: [row] });
  mocks.vm.mockResolvedValue({ data: vm });
  mocks.finish.mockResolvedValue({ data: { id } });
  mocks.update.mockReturnThis();
  mocks.provider.mockImplementation(async (method: string, path: string) => {
    if (method !== 'GET') throw new Error('Unexpected provider mutation');
    if (path === '/linode/instances/75') return { id: 75, region: 'us-east', tags: ['owner:me'] };
    if (path === '/volumes/333') throw { code: 'NOT_FOUND', status: 404 };
    if (path === '/volumes') return page([]);
    throw new Error('Unexpected provider read');
  });
});

const transitions = () => mocks.update.mock.calls.map(([patch]) => patch).filter(patch => patch.state);

describe('Managed block volume observer', () => {
  it('only finalizes deletion after both checks agree and releases the original lease', async () => {
    expect(await reconcileStorageVolumes()).toEqual({ checked: 1, completed: 1, review: 0, errors: 0, pending: 0 });
    expect(transitions()).toEqual([expect.objectContaining({ state: 'deleted', server_id: null, lease_token: null })]);
    expect(mocks.release).toHaveBeenCalledWith(8, lease);
    expect(mocks.provider).toHaveBeenCalledWith('GET', '/volumes', undefined, expect.objectContaining({
      headers: { 'X-Filter': JSON.stringify({ label: volume.label }) },
    }));
    expect(mocks.provider.mock.calls.every(([method]) => method === 'GET')).toBe(true);
  });

  it('keeps quota for existing volumes, timeouts, lost access and incomplete or contradictory lists', async () => {
    const base = mocks.provider.getMockImplementation()!;
    for (const detail of [volume, { code: 'TIMEOUT' }, { code: 'AUTH' }]) {
      mocks.provider.mockImplementation((method: string, path: string) => {
        if (path !== '/volumes/333') return base(method, path);
        if ('code' in detail) throw detail;
        return detail;
      });
      expect((await reconcileStorageVolumes()).completed).toBe(0);
    }
    for (const result of [page([volume]), { data: [], page: 1, pages: 2, results: 1 }, {}]) {
      mocks.provider.mockImplementation((method: string, path: string) => path === '/volumes' ? result : base(method, path));
      expect((await reconcileStorageVolumes()).completed).toBe(0);
    }
    expect(transitions()).toEqual([]);
    expect(mocks.release).not.toHaveBeenCalled();
  });

  it('recovers a lost create reply only from an exact tagged match and an independent direct read', async () => {
    mocks.queue.mockResolvedValue({ data: [{ ...row, state: 'review', pending_action: 'create', provider_volume_id: null }] });
    const base = mocks.provider.getMockImplementation()!;
    for (const candidate of [[], [volume, volume], [{ ...volume, tags: ['panel', 'owner:someone-else'] }], [volume]]) {
      mocks.provider.mockImplementation((method: string, path: string) => {
        if (path === '/volumes') return page(candidate);
        if (path === '/volumes/333') return volume;
        return base(method, path);
      });
      await reconcileStorageVolumes();
    }
    expect(transitions()).toEqual([expect.objectContaining({ state: 'detached', server_id: null, provider_volume_id: 333 })]);
    expect(mocks.release).toHaveBeenCalledOnce();
    expect(mocks.provider.mock.calls.every(([method]) => method === 'GET')).toBe(true);
  });

  it('checks the exact target boot profile for attaches and confirms detachment from the direct volume read', async () => {
    const base = mocks.provider.getMockImplementation()!;
    let attached = true;
    let assigned = false;
    mocks.provider.mockImplementation((method: string, path: string) => {
      if (path === '/volumes/333') return { ...volume, linode_id: attached ? 75 : null };
      if (path === '/linode/instances/75/configs/42') return { id: 42, devices: { sdb: { volume_id: assigned ? 333 : 999 } } };
      return base(method, path);
    });
    mocks.queue.mockResolvedValue({ data: [{ ...row, state: 'attaching', pending_action: 'attach', target_profile_id: 42 }] });
    expect((await reconcileStorageVolumes()).review).toBe(1);
    assigned = true;
    expect((await reconcileStorageVolumes()).completed).toBe(1);
    mocks.queue.mockResolvedValue({ data: [{ ...row, state: 'review', pending_action: 'detach' }] });
    expect((await reconcileStorageVolumes()).completed).toBe(0);
    attached = false;
    expect((await reconcileStorageVolumes()).completed).toBe(1);
    expect(transitions().map(v => v.state)).toEqual(['attached', 'detached']);
    expect(mocks.provider.mock.calls.every(([method]) => method === 'GET')).toBe(true);
  });

  it('leaves a stale claim, changed owner, missing intent or newer operation untouched', async () => {
    mocks.finish.mockResolvedValueOnce({ data: null });
    expect((await reconcileStorageVolumes()).pending).toBe(1);
    mocks.vm.mockResolvedValueOnce({ data: { ...vm, owner_id: 'another' } });
    expect((await reconcileStorageVolumes()).review).toBe(1);
    mocks.queue.mockResolvedValueOnce({ data: [{ ...row, pending_action: null }] });
    expect((await reconcileStorageVolumes()).review).toBe(1);
    expect(mocks.provider).not.toHaveBeenCalled();
    mocks.finish.mockResolvedValueOnce({ data: { id } }).mockResolvedValueOnce({ data: null });
    expect((await reconcileStorageVolumes()).errors).toBe(1);
    expect(mocks.release).not.toHaveBeenCalled();
  });
});
