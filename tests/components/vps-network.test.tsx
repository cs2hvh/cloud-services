import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VpsNetworkingTab } from '@/app/dashboard/services/compute/vps/[id]/_components/vps-networking-tab';
import { VpsOverviewTab } from '@/app/dashboard/services/compute/vps/[id]/_components/vps-overview-tab';
import type { ServerData } from '@/app/dashboard/services/compute/vps/[id]/_components/types';

const server: ServerData = {
  id: 1, vmid: null, node: null, name: 'web', os: 'Debian', ip: '192.0.2.44', location: null,
  provider: 'linode', status: 'stopped', cpu_cores: 2, memory_mb: 4096, disk_gb: 80,
  hourly_cost: 0.04, billing_start: null, created_at: '2026-01-01T00:00:00Z',
};
const props = { server, isRunning: false, isRDP: false, metrics: null, history: [], copyToClipboard: vi.fn() };

afterEach(() => vi.unstubAllGlobals());

describe('VM networking and billing presentation', () => {
  it('shows only assigned addresses and copies the observed connection command', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      ok: true, json: async () => ({ ok: true, data: {
        addresses: [{ address: '192.0.2.50', family: 'IPv4', scope: 'public', prefix: 27, gateway: '192.0.2.33', reverse_dns: 'web.example.org' }],
        observed_at: '2026-01-02T00:00:00Z', transfer_used_bytes: 0,
      } }),
    });
    vi.stubGlobal('fetch', (url: string) => {
      if (url.endsWith('/network')) return fetcher();
      if (url.endsWith('/firewall')) return Promise.resolve({ ok: true, json: async () => ({ ok: true, policies: [], data: [] }) });
      const data = url.includes('view=transfer') ? { bytes_in: 1024, bytes_out: 1024, bytes_total: 2048 } : [];
      return Promise.resolve({ ok: true, json: async () => ({ data }) });
    });
    const { container } = render(<VpsNetworkingTab {...props} />);
    expect(await screen.findByText('192.0.2.50/27')).toBeInTheDocument();
    expect(screen.getByText('192.0.2.33')).toBeInTheDocument();
    expect(screen.getByText('web.example.org')).toBeInTheDocument();
    expect(screen.getByText('0 B')).toBeInTheDocument();
    expect(await screen.findByText('2 KB')).toBeInTheDocument();
    expect(screen.getByText('Interfaces and routing')).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/vmbr1|eth1|10\.0\.|Add interface|192\.0\.2\.44/);
    fireEvent.click(screen.getByRole('button', { name: 'Copy SSH command' }));
    expect(props.copyToClipboard).toHaveBeenCalledWith('ssh root@192.0.2.50', 'SSH command');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    await screen.findByRole('button', { name: 'Refresh' });
  });

  it('labels saved data on failure and permits retry', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
    render(<VpsNetworkingTab {...props} />);
    expect(await screen.findByText(/update failed/)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Retry' }).length).toBeGreaterThan(0);
    expect(screen.getByText('Saved IPv4')).toBeInTheDocument();
    expect(screen.queryByText('0 B')).toBeNull();
  });

  it('uses saved details for legacy VMs without making provider calls', () => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    render(<VpsNetworkingTab {...props} server={{...server, provider: 'proxmox'}} />);
    expect(screen.getByText('debian@192.0.2.44')).toBeInTheDocument();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('explains stopped charges and omits guessed invoice dates', () => {
    const { container } = render(<VpsOverviewTab {...props} isProvisioning={false} isFailed={false}
      memGB={4} accessCmd="ssh root@192.0.2.44" dailyCost={0.96} monthlyCost={28.8} />);
    expect(container.textContent).toMatch(/Stopped VMs remain billable/);
    expect(container.textContent).not.toMatch(/paused|Next invoice|per second|Download .pem/);
  });
});
