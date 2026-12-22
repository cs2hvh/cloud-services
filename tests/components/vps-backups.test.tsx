import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LinodeBackupsTab } from '@/app/dashboard/services/compute/vps/[id]/_components/linode-backups-tab';
import type { ServerData } from '@/app/dashboard/services/compute/vps/[id]/_components/types';

vi.mock('sonner', () => ({ toast: { success: vi.fn() } }));
vi.mock('@/app/dashboard/services/compute/vps/[id]/_components/vm-controls', () => ({
  ServerPreferences: () => <h3>Backup schedule</h3>,
}));
const server: ServerData = {
  id: 7, name: 'web-01', vmid: null, node: null, os: 'Debian', ip: '', location: 'us-east',
  provider: 'linode', status: 'running', cpu_cores: 2, memory_mb: 4096, disk_gb: 80,
  hourly_cost: 0.04, billing_start: null, created_at: '2026-01-01T00:00:00Z',
};
const point = { id: 9, region: 'us-east', type: 'snapshot', label: 'baseline', status: 'successful', available: true,
  created: '2026-01-01T12:30:00', finished: '2026-01-01T12:35:00', disks: [{ size: 2048, filesystem: 'ext4' }] };
const overview = { ok: true, enabled: true, pricing: { hourlyUSD: 0.01, monthlyUSD: 7.2 },
  backups: { snapshot: { current: point, in_progress: null }, automatic: [] } };

function mount(data: unknown = overview) {
  const fetcher = vi.fn().mockResolvedValue({ ok: true, json: async () => data });
  vi.stubGlobal('fetch', fetcher);
  const { container } = render(<LinodeBackupsTab server={server} />);
  return { fetcher, container };
}
afterEach(() => vi.unstubAllGlobals());

describe('Backups panel', () => {
  it('requires the VM name to confirm overwrite and retains the schedule', async () => {
    const { fetcher, container } = mount();
    const restore = await screen.findByRole('button', { name: 'Restore' });
    expect(screen.getByText('Backup schedule')).toBeInTheDocument();
    const dialog = container.querySelector('dialog')!;
    dialog.showModal = () => dialog.setAttribute('open', '');
    dialog.close = () => dialog.removeAttribute('open');
    fireEvent.click(restore);
    const confirm = within(dialog).getByRole('button', { name: 'Overwrite and restore' });
    expect(confirm).toBeDisabled();
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'web-01' } });
    fireEvent.click(confirm);
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ action: 'restore', backupId: 9, overwrite: true });
  });
  it('requires confirmation before replacing a snapshot', async () => {
    const { fetcher, container } = mount();
    const take = await screen.findByRole('button', { name: 'Take snapshot' });
    const dialog = container.querySelector('dialog')!;
    dialog.showModal = () => dialog.setAttribute('open', '');
    fireEvent.click(take);
    expect(dialog).toHaveTextContent('permanently deletes');
    expect(within(dialog).getByRole('button', { name: 'Replace snapshot' })).toBeEnabled();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('blocks purchase without an add-on quote', async () => {
    mount({ ...overview, enabled: false, pricing: { hourlyUSD: null, monthlyUSD: null } });
    expect(await screen.findByRole('button', { name: 'Enable backups' })).toBeDisabled();
    expect(screen.getByText('Backup price unavailable')).toBeInTheDocument();
  });
  it('offers a retry after a failed read', async () => {
    const { fetcher } = mount({ ok: false });
    const retry = await screen.findByRole('button', { name: 'Retry' });
    fetcher.mockResolvedValue({ ok: true, json: async () => overview });
    fireEvent.click(retry);
    expect(await screen.findByText('baseline')).toBeInTheDocument();
  });
});
