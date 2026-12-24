import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { VpsStorageTab } from '@/app/dashboard/services/compute/vps/[id]/_components/vps-storage-tab';
import type { ServerData } from '@/app/dashboard/services/compute/vps/[id]/_components/types';

// Exercise the real storage form and its submit handler without mounting a
// portal backed by a second React copy in the isolated dashboard test runner.
vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
  DialogContent: 'div', DialogDescription: 'p', DialogFooter: 'footer', DialogHeader: 'header', DialogTitle: 'h2',
}));

const server: ServerData = {
  id: 8, vmid: null, node: null, name: 'web', os: 'Debian', ip: '', location: null, provider: 'linode',
  status: 'stopped', cpu_cores: 2, memory_mb: 4096, disk_gb: 80, hourly_cost: 0.04, billing_start: null, created_at: '',
};
const inventory = {
  capacity_mb: 20000, allocated_mb: 8000, unallocated_mb: 12000, state: 'stopped', rescue_network: 'public',
  disks: [{ id: 10, label: 'Records', size_mb: 8000, filesystem: 'ext4', status: 'ready', can_delete: true }],
  profiles: [], volumes: [{ label: 'Archive', size_gb: 32, status: 'active' }], volumes_complete: true,
};
const reply = (data: object) => ({ ok: true, json: async () => ({ ok: true, data }) });

afterEach(() => { vi.unstubAllGlobals(); });

describe('Storage and boot panel', () => {
  it('only offers deletion on detached volumes and requires the exact label', async () => {
    const item = { id: '4a814c64-90d7-4290-b767-044510ce9ba8', label: 'Archive', state: 'detached', size_gb: 32 };
    const block_storage = {
      region: 'us-east', platform_funded: false,
      items: [item, { ...item, id: 'b', state: 'attached' }, { ...item, id: 'c', state: 'deleting' }],
    };
    const fetcher = vi.fn().mockResolvedValueOnce(reply({ ...inventory, block_storage }))
      .mockResolvedValueOnce(reply({ action: 'volume.delete', status: 'accepted', volume_id: item.id }));
    vi.stubGlobal('fetch', fetcher);
    render(<VpsStorageTab server={server} onRefresh={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete volume' }));
    const dialog = within(screen.getByRole('dialog'));
    const submit = dialog.getByRole('button', { name: 'Delete volume' });
    expect(dialog.getByText(/cannot be undone/)).toBeInTheDocument();
    fireEvent.change(dialog.getByRole('textbox'), { target: { value: 'archive' } });
    expect(submit).toBeDisabled();
    fireEvent.change(dialog.getByRole('textbox'), { target: { value: 'Archive' } });
    fireEvent.click(submit);
    expect(await screen.findByText(/Request accepted/)).toBeInTheDocument();
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({
      action: 'volume.delete', volume_id: item.id, expected_label: 'Archive', confirm: true,
    });
  });
  it('keeps new volumes disabled by default and asks for explicit funded capacity', async () => {
    const allowance = { max_gb: 60, available_gb: 40, allocated_gb: 20, available_slots: 1, max_volumes: 2, region: 'us-east', items: [] };
    const fetcher = vi.fn()
      .mockResolvedValueOnce(reply({ ...inventory, block_storage: { ...allowance, platform_funded: false } }))
      .mockResolvedValueOnce(reply({ ...inventory, block_storage: { ...allowance, platform_funded: true } }))
      .mockResolvedValueOnce(reply({ action: 'volume.create', status: 'accepted' }));
    vi.stubGlobal('fetch', fetcher);
    render(<VpsStorageTab server={server} onRefresh={vi.fn()} />);
    expect(await screen.findByText(/require a funded storage allowance/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create volume' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Create volume' }));
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.change(dialog.getByRole('textbox'), { target: { value: 'Archive' } });
    const size = dialog.getByRole('spinbutton');
    expect(size).toHaveAttribute('max', '40');
    fireEvent.change(size, { target: { value: '10' } });
    const submit = dialog.getByRole('button', { name: 'Create volume' });
    expect(submit).toBeDisabled();
    fireEvent.click(dialog.getByRole('checkbox', { name: /funded allowance/ }));
    fireEvent.click(submit);
    expect(await screen.findByText(/Request accepted/)).toBeInTheDocument();
    expect(JSON.parse(fetcher.mock.calls[2][1].body)).toEqual({
      action: 'volume.create', label: 'Archive', platform_funded: true, size_gb: 10, confirm: true,
    });
  });

  it('checks disk detail reads and prevents sending mismatched disk passwords', async () => {
    const system = { ...inventory.disks[0], can_reset_password: true };
    const fetcher = vi.fn().mockResolvedValueOnce(reply({ ...inventory, disks: [system] }))
      .mockResolvedValueOnce(reply({ disk: system, profiles: [{ id: 4, label: 'Primary boot' }] }));
    vi.stubGlobal('fetch', fetcher);
    const { unmount } = render(<VpsStorageTab server={server} onRefresh={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Disk details' }));
    expect(await screen.findByText('Primary boot')).toBeInTheDocument();
    expect(fetcher.mock.calls[1][0]).toBe('/api/services/compute/vms/8/storage?disk_id=10');
    unmount();
    fetcher.mockResolvedValueOnce(reply({ ...inventory, disks: [system] }));
    render(<VpsStorageTab server={server} onRefresh={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reset password' }));
    const dialog = within(screen.getByRole('dialog'));
    const pass = dialog.getByLabelText('New root password');
    expect(pass).toHaveAttribute('type', 'password');
    fireEvent.change(pass, { target: { value: 'Fictional-Example-123!' } });
    fireEvent.change(dialog.getByLabelText('Repeat password'), { target: { value: 'Mismatch-example-234!' } });
    fireEvent.click(dialog.getByRole('checkbox'));
    fireEvent.click(dialog.getByRole('button', { name: 'Reset disk password' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/matching passwords/);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('preselects the actual kernel, root and swap when editing a profile', async () => {
    const profile = {
      id: 42, label: 'Normal', kernel: 'Latest 64-bit', root_device: '/dev/sda',
      devices: [{ slot: 'sda', disk_id: 10 }, { slot: 'sdb', disk_id: 11 }], editable: true, can_update: true,
    };
    const swap = { ...inventory.disks[0], label: 'Swap', id: 11, filesystem: 'swap' };
    const fetcher = vi.fn().mockResolvedValueOnce(reply({ ...inventory, disks: [...inventory.disks, swap], profiles: [profile] }))
      .mockResolvedValueOnce(reply({ action: 'profile.update', status: 'accepted' }));
    vi.stubGlobal('fetch', fetcher);
    render(<VpsStorageTab server={server} onRefresh={vi.fn()} />);
    fireEvent.click(await screen.findByText('Edit devices & kernel'));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByRole('combobox', { name: /System disk/ })).toHaveValue('10');
    expect(dialog.getByRole('combobox', { name: /Swap disk/ })).toHaveValue('11');
    const kernel = dialog.getByRole('combobox', { name: 'Kernel' });
    expect(kernel).toHaveValue('latest');
    fireEvent.change(kernel, { target: { value: 'distribution' } });
    fireEvent.click(dialog.getByRole('checkbox'));
    fireEvent.click(dialog.getByRole('button', { name: 'Update boot profile' }));
    expect(await screen.findByText(/Request accepted/)).toBeInTheDocument();
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({
      action: 'profile.update', profile_id: 42, expected_label: 'Normal',
      kernel: 'distribution', root_disk_id: 10, swap_disk_id: 11, confirm: true,
    });
  });
  it('offers retry, shows actual capacity and distinguishes missing volume data', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce({ ok: false, json: async () => ({ error: 'Unavailable' }) })
      .mockResolvedValueOnce(reply({ ...inventory, volumes: [], volumes_complete: false }));
    vi.stubGlobal('fetch', fetcher);
    render(<VpsStorageTab server={server} onRefresh={vi.fn()} />);
    expect(screen.getByRole('status')).toHaveTextContent(/Loading/);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('12,000 MB unallocated')).toBeInTheDocument();
    expect(screen.getByText(/volume information is unavailable/)).toBeInTheDocument();
    expect(screen.queryByText(/No block storage/)).toBeNull();
  });

  it('shows attached volumes read-only and requires an exact disk label before deletion', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(reply(inventory))
      .mockResolvedValueOnce(reply({ action: 'disk.delete', status: 'accepted' }));
    vi.stubGlobal('fetch', fetcher);
    render(<VpsStorageTab server={server} onRefresh={vi.fn()} />);
    expect(await screen.findByText('Archive')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const dialog = within(screen.getByRole('dialog'));
    const submit = dialog.getByRole('button', { name: 'Delete disk' });
    expect(submit).toBeDisabled();
    fireEvent.change(dialog.getByRole('textbox'), { target: { value: 'records' } });
    expect(submit).toBeDisabled();
    fireEvent.change(dialog.getByRole('textbox'), { target: { value: 'Records' } });
    fireEvent.click(submit);
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(fetcher.mock.calls[1][0]).toBe('/api/services/compute/vms/8/storage');
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({
      action: 'disk.delete', disk_id: 10, expected_label: 'Records', confirm: true,
    });
    expect(await screen.findByText(/Request accepted/)).toBeInTheDocument();
  });

  it('keeps legacy providers out of storage calls and disables changes while running', async () => {
    const fetcher = vi.fn().mockResolvedValue(reply({ ...inventory, read_only_reason: 'Stop the server first.' }));
    vi.stubGlobal('fetch', fetcher);
    const { rerender } = render(<VpsStorageTab server={{ ...server, provider: 'proxmox' }} onRefresh={vi.fn()} />);
    expect(fetcher).not.toHaveBeenCalled();
    rerender(<VpsStorageTab server={{ ...server, status: 'running' }} onRefresh={vi.fn()} />);
    expect(await screen.findByRole('button', { name: 'Create disk' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Boot into rescue mode' })).toBeDisabled();
  });

  it('requires a selected rescue disk and console acknowledgement before submitting', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(reply(inventory))
      .mockResolvedValueOnce(reply({ action: 'rescue.boot', status: 'accepted' }));
    vi.stubGlobal('fetch', fetcher);
    render(<VpsStorageTab server={server} onRefresh={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Boot into rescue mode' }));
    const dialog = within(screen.getByRole('dialog'));
    const submit = dialog.getByRole('button', { name: 'Boot into rescue mode' });
    expect(submit).toBeDisabled();
    expect(dialog.getByText(/assigns a public IP address/)).toBeInTheDocument();
    expect(dialog.getByText(/boot a normal profile/)).toBeInTheDocument();
    fireEvent.click(dialog.getByRole('checkbox', { name: /Records/ }));
    expect(dialog.getByText('/dev/sda')).toBeInTheDocument();
    fireEvent.click(dialog.getByRole('checkbox', { name: /confirm this change/ }));
    expect(submit).toBeDisabled();
    fireEvent.click(dialog.getByRole('checkbox', { name: /console access is required/ }));
    fireEvent.click(submit);
    expect(await screen.findByText(/Rescue boot requested/)).toBeInTheDocument();
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({
      action: 'rescue.boot', disk_ids: [10], console_acknowledged: true, confirm: true,
    });
  });
});
