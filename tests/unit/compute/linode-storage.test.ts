import { describe, expect, it, vi } from 'vitest';
import { mapStorage, readStorage, StorageError } from '@/lib/services/compute/providers/linode/storage';
import { isVolumeCommand, storageCommand, planStorageChange } from '@/lib/services/compute/providers/linode/storage-actions';
import { providerLabel } from '@/lib/services/compute/providers/linode/storage-ledger';
vi.mock('@/lib/supabase/server', () => ({ createWorkerClient: () => { throw new Error('Migration not available'); } }));

const request = vi.hoisted(() => vi.fn());
vi.mock('@/lib/services/linode/client', () => ({ LinodeClient: { request } }));

const server = { id: 8, instanceId: 101, owner: 'customer', status: 'stopped' };
const instance = {
  id: 101, region: 'us-ord', interface_generation: 'legacy_config', specs: { disk: 50000 },
  status: 'offline', tags: ['panel', 'owner:customer'],
};
const disk = { id: 11, label: 'System', size: 20000, filesystem: 'ext4', status: 'ready', disk_encryption: 'enabled' };
const data = { ...disk, id: 12, label: 'Data', size: 4096 };
const swap = { ...disk, id: 13, label: 'Swap', size: 512, filesystem: 'swap' };
const disks = [disk, data, swap];
const profile = {
  id: 21, label: 'Normal', root_device: '/dev/sda', run_level: 'default', kernel: 'linode/grub2',
  interfaces: [{ purpose: 'public' }], devices: { sda: { disk_id: 11, volume_id: null }, sdb: null },
  comments: 'PRIVATE',
};
const volumeId = 'ff1ccb07-70e7-492d-8e9e-b992b08af81a';
const volume = { id: 31, linode_id: 101, label: providerLabel(volumeId), region: 'us-ord', size: 25, status: 'active',
  tags: ['PRIVATE', 'owner:customer', `volume:${volumeId}`] };
const ledger = {
  max_gb: 100, max_volumes: 2, funded: true,
  rows: [{ id: volumeId, label: 'Archive', owner_id: 'customer', server_id: 8, provider_volume_id: 31,
    region: 'us-ord', size_gb: 25, state: 'attached' as const }],
};
const inventory = mapStorage(server, instance, disks, [profile], [volume]);

describe('Instance storage', () => {
  it('projects only explicitly attached volumes and known device references', () => {
    const linked = { ...profile, devices: {
      ...profile.devices, sdb: { volume_id: 31 }, sdc: { volume_id: 32 },
    } };
    const view = mapStorage(server, instance, disks, [linked], [
      volume, { ...volume, id: 32, linode_id: 102, label: 'PRIVATE' },
      { ...volume, id: 33, tags: ['owner:someone-else'], label: 'PRIVATE' },
      { ...volume, id: 34, linode_id: null, label: 'PRIVATE' },
    ], ledger);
    expect(view.allocated_mb).toBe(24608);
    expect(view.unallocated_mb).toBe(25392);
    expect(view.volumes).toEqual([{ id: volumeId, label: 'Archive', size_gb: 25, status: 'active' }]);
    expect(view.volumes_complete).toBe(false);
    expect(view.profiles[0].devices).toContainEqual({ slot: 'sdc', kind: 'unavailable' });
    expect(JSON.stringify(view)).not.toMatch(/PRIVATE|linode_id|provider_volume_id|owner:|comments|interfaces/);
    expect(view.profiles[0].editable).toBe(false);
  });

  it('requires durable ownership and matching provider identity before showing or booting attached volumes', () => {
    const profileWithVolume = { ...profile, devices: { ...profile.devices, sdb: { volume_id: 31 } } };
    const safe = mapStorage(server, instance, disks, [profileWithVolume], [volume], ledger);
    expect(safe.profiles[0]).toMatchObject({ bootable: true, editable: false, can_update: false });
    expect(safe.block_storage).toMatchObject({ available_gb: 75, available_slots: 1 });
    for (const view of [
      mapStorage(server, instance, disks, [profileWithVolume], [volume]),
      mapStorage(server, instance, disks, [profileWithVolume], [{ ...volume, tags: ['owner:customer'] }], ledger),
      mapStorage(server, instance, disks, [profileWithVolume], [{ ...volume, region: 'us-east' }], ledger),
    ]) {
      expect(view.volumes).toHaveLength(0);
      expect(view.profiles[0].bootable).toBe(false);
    }
  });

  it('restricts password changes to system disks and validates local profile updates', () => {
    const cmd = { action: 'disk.password', disk_id: 11, password: 'Generated-test-only-12!', confirm: true } as const;
    expect(planStorageChange(inventory, cmd)).toEqual({ method: 'POST', path: '/disks/11/password', body: { password: cmd.password } });
    for (const disk_id of [12, 13, 900]) expect(() => planStorageChange(inventory, { ...cmd, disk_id })).toThrow(StorageError);
    expect(storageCommand.safeParse({ ...cmd, password: 'short' }).success).toBe(false);
    const update = { action: 'profile.update', profile_id: 21, expected_label: 'Normal', root_disk_id: 11,
      kernel: 'latest', data_disk_id: 12, confirm: true } as const;
    expect(planStorageChange(inventory, update)).toEqual({
      method: 'PUT', path: '/configs/21', body: { kernel: 'linode/latest-64bit', root_device: '/dev/sda',
        devices: { sda: { disk_id: 11 }, sdb: { disk_id: 12 }, sdc: null } },
    });
    expect(() => planStorageChange(inventory, { ...update, data_disk_id: 900 })).toThrow(StorageError);
    expect(() => planStorageChange(inventory, { ...update, expected_label: 'Stale' })).toThrow(StorageError);
  });

  it('rejects inconsistent parents, duplicate IDs and incomplete profiles', () => {
    expect(() => mapStorage(server, { ...instance, id: 10 }, disks, [], [])).toThrow(StorageError);
    expect(() => mapStorage(server, { ...instance, tags: ['owner:another'] }, disks, [], [])).toThrow(StorageError);
    expect(() => mapStorage(server, instance, [{ ...disk, linode_id: 102 }], [], [])).toThrow(StorageError);
    expect(() => mapStorage(server, instance, [disk, disk], [], [])).toThrow(StorageError);
    expect(() => mapStorage(server, instance, disks, [{ id: 3, label: 'Bad map' }], [])).toThrow(StorageError);
    expect(mapStorage(server, instance, disks, [profile], null).volumes_complete).toBe(false);
  });

  it('reads all scoped pages, tolerates unavailable volumes and refuses partial disk lists', async () => {
    request.mockImplementation(async (_method: string, path: string) => {
      if (path.includes('/volumes?')) throw new Error('unavailable');
      if (path.includes('/configs?')) return { page: 1, pages: 1, results: 1, data: [profile] };
      if (path.includes('/disks?page=1&')) return { page: 1, pages: 2, results: 2, data: [disk] };
      if (path.includes('/disks?page=2&')) return { page: 2, pages: 2, results: 2, data: [data] };
      return instance;
    });
    const view = await readStorage(server);
    expect(view.disks.map(d => d.id)).toEqual([11, 12]);
    expect(view.volumes_complete).toBe(false);
    expect(request.mock.calls.every(([, path]) => /^\/linode\/instances\/101(?:\/|$)/.test(path))).toBe(true);
    request.mockImplementation(async (_m: string, path: string) => path.includes('?')
      ? { page: 1, pages: 1, results: 3, data: [] } : instance);
    await expect(readStorage(server)).rejects.toThrow(StorageError);
  });

  it('requires confirmation, safe integer IDs and no extra provider fields', () => {
    const cmd = { action: 'disk.clone', disk_id: 11, confirm: true };
    for (const value of [
      { ...cmd, confirm: false }, { ...cmd, disk_id: '11' }, { ...cmd, disk_id: 3.5 },
      { ...cmd, disk_id: Number.MAX_SAFE_INTEGER + 1 }, { ...cmd, volume_id: 31 },
      { action: 'profile.boot', profile_id: 21, confirm: true, interfaces: [] },
      { action: 'volume.create', size: 50, confirm: true },
    ]) expect(storageCommand.safeParse(value).success).toBe(false);
  });

  it('requires explicit recovery acknowledgement and rejects external devices and invalid selections', () => {
    const cmd = { action: 'rescue.boot', disk_ids: [11], console_acknowledged: true, confirm: true } as const;
    for (const fields of [
      { confirm: false }, { console_acknowledged: undefined }, { disk_ids: [] }, { disk_ids: ['11'] },
      { disk_ids: [0] }, { disk_ids: [1, 2, 3, 4, 5, 6, 7, 8] }, { volume_id: 31 },
      { config_id: 21 }, { devices: { sdh: { disk_id: 11 } } },
    ]) expect(storageCommand.safeParse({ ...cmd, ...fields }).success).toBe(false);
    for (const ids of [[11, 11], [11, 999], [31]]) {
      expect(() => planStorageChange(inventory, { ...cmd, disk_ids: ids })).toThrow(StorageError);
    }
  });

  it('assigns only the selected local disks in order, reserving sdh for recovery', () => {
    const local = Array.from({ length: 7 }, (_, index) => ({ ...disk, id: index + 1, size: 1000 }));
    const view = mapStorage(server, instance, local, [], [volume]);
    expect(view.rescue_network).toBe('public');
    const cmd = { action: 'rescue.boot' as const, disk_ids: [7, 6, 5, 4, 3, 2, 1], confirm: true as const, console_acknowledged: true as const };
    expect(planStorageChange(view, cmd)).toEqual({
      path: '/rescue', method: 'POST', body: { devices: {
        sda: { disk_id: 7 }, sdb: { disk_id: 6 }, sdc: { disk_id: 5 }, sdd: { disk_id: 4 },
        sde: { disk_id: 3 }, sdf: { disk_id: 2 }, sdg: { disk_id: 1 },
      } },
    });
    expect(mapStorage(server, { ...instance, interface_generation: 'linode' }, local, [], []).rescue_network).toBe('existing');
    for (const disabled of [
      mapStorage(server, { ...instance, interface_generation: undefined }, local, [], []),
      mapStorage(server, { ...instance, status: 'running' }, local, [], []),
      mapStorage(server, { ...instance, status: 'stopped' }, local, [], []),
      mapStorage(server, instance, [{ ...local[0], status: 'not ready' }, ...local.slice(1)], [], []),
    ]) expect(() => planStorageChange(disabled, cmd)).toThrow(StorageError);
  });

  it('maps local disk operations and enforces capacity, growth and assignment rules', () => {
    const plan = (fields: object) => {
      const command = storageCommand.parse({ ...fields, confirm: true });
      if (isVolumeCommand(command)) throw new Error('Expected local command');
      return planStorageChange(inventory, command);
    };
    expect(plan({ action: 'disk.create', label: 'Extra', size_mb: 100 })).toEqual({
      path: '/disks', method: 'POST', body: { label: 'Extra', size: 100 },
    });
    expect(plan({ action: 'disk.rename', disk_id: 11, label: 'Root' }).body).toEqual({ label: 'Root' });
    expect(plan({ action: 'disk.clone', disk_id: 12 }).path).toBe('/disks/12/clone');
    expect(plan({ action: 'disk.grow', disk_id: 12, size_mb: 5000 }).body).toEqual({ size: 5000 });
    expect(plan({ action: 'disk.delete', disk_id: 12, expected_label: 'Data' }).method).toBe('DELETE');
    for (const fields of [
      { action: 'disk.grow', disk_id: 11, size_mb: 100 },
      { action: 'disk.grow', disk_id: 11, size_mb: 49999 },
      { action: 'disk.clone', disk_id: 999 },
      { action: 'disk.delete', disk_id: 11, expected_label: 'System' },
      { action: 'disk.delete', disk_id: 12, expected_label: 'Old name' },
      { action: 'disk.create', label: 'Extra', size_mb: 30000 },
    ]) expect(() => plan(fields)).toThrow(StorageError);
  });

  it('builds a local-only profile, checks every disk and protects the last profile', () => {
    const cmd = {
      action: 'profile.create', root_disk_id: 11, data_disk_id: 12, swap_disk_id: 13,
      kernel: 'distribution', label: 'Alternate', confirm: true,
    } as const;
    expect(planStorageChange(inventory, cmd).body).toEqual({
      label: 'Alternate', root_device: '/dev/sda', interfaces: [{ purpose: 'public' }], kernel: 'linode/grub2',
      devices: { sda: { disk_id: 11 }, sdb: { disk_id: 12 }, sdc: { disk_id: 13 } },
    });
    for (const invalid of [{ root_disk_id: 13 }, { swap_disk_id: 999 }, { data_disk_id: 11 }, { data_disk_id: 99 }]) {
      expect(() => planStorageChange(inventory, { ...cmd, ...invalid })).toThrow(StorageError);
    }
    const remove = { action: 'profile.delete', profile_id: 21, expected_label: 'Normal', confirm: true } as const;
    expect(() => planStorageChange(inventory, remove)).toThrow(StorageError);
    const two = mapStorage(server, instance, disks, [profile, { ...profile, id: 22, label: 'Alt' }], []);
    expect(planStorageChange(two, remove).path).toBe('/configs/21');
    expect(planStorageChange(inventory, { action: 'profile.boot', profile_id: 21, confirm: true }).body)
      .toEqual({ config_id: 21 });
  });

  it('blocks stale state, missing owner tags, private networks and unverified attached resources', () => {
    const boot = { action: 'profile.boot', profile_id: 21, confirm: true } as const;
    for (const view of [
      mapStorage(server, { ...instance, status: 'running' }, disks, [profile], []),
      mapStorage(server, { ...instance, tags: [] }, disks, [profile], []),
      mapStorage(server, instance, [{ ...disk, status: 'not ready' }], [profile], []),
      mapStorage(server, instance, disks, [{ ...profile, interfaces: [{ purpose: 'vpc' }] }], []),
      mapStorage(server, instance, disks, [{ ...profile, devices: { sda: { disk_id: 999 } } }], []),
      mapStorage(server, instance, disks, [{ ...profile, devices: { ...profile.devices, sdb: { volume_id: 99 } } }], []),
    ]) expect(() => planStorageChange(view, boot)).toThrow(StorageError);
  });
});
