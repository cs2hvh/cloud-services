import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { VpsHeader } from '@/app/dashboard/services/compute/vps/[id]/_components/vps-header';
import { VpsStatsRow } from '@/app/dashboard/services/compute/vps/[id]/_components/vps-stats-row';
import type { ServerData } from '@/app/dashboard/services/compute/vps/[id]/_components/types';

vi.mock('@/components/dashboard/compute/vps/os-icons', () => ({ OsImg: () => null }));
vi.mock('next/link', () => ({ default: 'a' }));

const server: ServerData = {
  id: 1, vmid: null, node: null, name: 'web', os: 'Debian', ip: '', location: null,
  provider: 'linode', status: 'running', cpu_cores: 2, memory_mb: 4096, disk_gb: 80,
  hourly_cost: 0.04, billing_start: null, created_at: '2026-01-01T00:00:00Z',
};
const sample = { time: 200, cpu: 34, mem_pct: 0, disk_read: 12, disk_write: 0, net_in: 0, net_out: 2048 };
const metrics = {
  ...sample, mem_used: 0, mem_total: 4096 * 1024 ** 2, uptime: 0, status: 'running', timestamp: '',
};
const props = { server, isRunning: true, vmMetrics: metrics, memGB: 4, monthlyCost: 28.8 };

describe('VM measurements', () => {
  it('shows allocation and the monthly estimate when the provider has no history', () => {
    const { container } = render(<VpsStatsRow {...props} history={[]} />);
    expect(screen.getByText(/usage unavailable/)).toBeInTheDocument();
    expect(screen.getByText('$28.80')).toBeInTheDocument();
    expect(screen.getByText('Estimate for 720 hours')).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/Live|NVMe|15m|Network|Disk I\/O/);
  });

  it('charts actual samples and distinguishes throughput from written blocks', () => {
    const history = [{ ...sample, time: 100, cpu: 17, net_out: 0, disk_read: 6 }, sample];
    const { container } = render(<VpsStatsRow {...props} history={history} />);
    const bars = container.querySelectorAll<HTMLElement>('[aria-hidden="true"] > div');
    expect(Array.from(bars, (el) => el.style.height)).toEqual(['17%', '34%', '0%', '100%', '50%', '100%']);
    expect(screen.getByText('KB/s')).toBeInTheDocument();
    expect(screen.getByText('blocks')).toBeInTheDocument();
    expect(screen.getByText('Latest sample')).toBeInTheDocument();
    expect(screen.getByText(/usage not reported/)).toBeInTheDocument();
  });

  it('keeps Proxmox memory and distinguishes cumulative counters from sampled rates', () => {
    const proxmox = {
      ...props, server: { ...server, provider: 'proxmox' as const },
      vmMetrics: { ...metrics, mem_pct: 25, mem_used: 1024 ** 3, net_out: 1024 ** 3 },
    };
    const { rerender } = render(<VpsStatsRow {...proxmox} history={[]} />);
    expect(screen.getByText('25%')).toBeInTheDocument();
    expect(screen.getByText('Outbound total')).toBeInTheDocument();
    rerender(<VpsStatsRow {...proxmox} history={[sample]} />);
    expect(screen.getByText('KB/s')).toBeInTheDocument();
    expect(screen.getByText('Read')).toBeInTheDocument();
  });

  it('only shows uptime when the page provides a measurement', () => {
    const header = { server, actingPower: false, memGB: 4, monthlyCost: 28.8, accessCmd: '', onPowerAction: vi.fn() };
    const { rerender } = render(<VpsHeader {...header} uptime="" />);
    expect(screen.queryByText(/^Up\b/)).toBeNull();
    rerender(<VpsHeader {...header} uptime="2h 5m" />);
    expect(screen.getByText('Up 2h 5m')).toBeInTheDocument();
  });
});
