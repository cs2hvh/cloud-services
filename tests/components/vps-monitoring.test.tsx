import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerData } from '@/app/dashboard/services/compute/vps/[id]/_components/types';
import { VpsMonitoringTab } from '@/app/dashboard/services/compute/vps/[id]/_components/vps-monitoring-tab';

const server: ServerData = {
  id: 1, vmid: null, node: null, name: 'web', os: 'Debian', ip: '', location: null,
  provider: 'linode', status: 'running', cpu_cores: 2, memory_mb: 4096, disk_gb: 80,
  hourly_cost: 0.04, billing_start: null, created_at: '2026-01-01T00:00:00Z',
};
const sample = {
  time: Date.UTC(2026, 0, 1, 12, 30) / 1000, cpu: 30, mem_pct: 0,
  disk_read: 17, disk_write: 0, net_in: 1024, net_out: 2048,
};
const props = {
  server, isRunning: true, loading: false, error: null, onRefetch: vi.fn(),
  metrics: { ...sample, status: 'running', mem_used: 0, mem_total: 4096 * 1024 ** 2, uptime: 0, timestamp: '' },
  history: [{ ...sample, time: sample.time - 300 }, sample],
};

describe('VM monitoring', () => {
  it('keeps modern disk IOPS separate from legacy block counts and hides missing traffic', () => {
    const samples = props.history.map(h => ({ ...h, disk_iops: 1.25, disk_read: null, net_out: null }));
    const { container } = render(<VpsMonitoringTab {...props} history={samples}
      metrics={{ ...props.metrics, disk_iops: 1.25, disk_read: null, net_out: null }} />);
    expect(screen.getAllByText('1.25 IOPS')).toHaveLength(2);
    expect(container.textContent).not.toMatch(/Disk writes|blocks|NaN|undefined/);
    expect(screen.getAllByText('Network Out')).toHaveLength(1);
  });
  it('labels sampled traffic and blocks written consistently in cards and charts', () => {
    const { container } = render(<VpsMonitoringTab {...props} />);
    expect(screen.getAllByText('2 KB/s')).toHaveLength(2);
    expect(screen.getAllByText('17 blocks')).toHaveLength(2);
    expect(screen.getAllByText('Disk writes')).toHaveLength(2);
    expect(screen.getByText(/Last history sample · 2026-01-01 12:30 UTC/)).toBeInTheDocument();
    expect(screen.getByText(/Usage history · 2 samples/)).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/IOPS|Memory %|0h 0m|last hour|live|15s refresh/i);
  });

  it.each([
    { reason: 'empty history', history: [], error: null },
    { reason: 'failed refresh with cached readings', history: props.history, error: 'Metrics unavailable' },
  ])('offers retry and suppresses readings after $reason', ({ history, error }) => {
    const onRefetch = vi.fn();
    const { container } = render(
      <VpsMonitoringTab {...props} error={error} history={history} onRefetch={onRefetch} />,
    );
    expect(screen.getByRole('status')).toHaveTextContent(/unavailable/i);
    expect(container.textContent).not.toMatch(/CPU Usage|IOPS|KB\/s/);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRefetch).toHaveBeenCalledTimes(1);
  });

  it('uses Proxmox byte totals only until RRD rates are available', () => {
    const proxmox = {
      ...props, server: { ...server, provider: 'proxmox' as const },
      metrics: { ...props.metrics, net_out: 8192, disk_read: 4096, uptime: 86400 },
    };
    const { rerender } = render(<VpsMonitoringTab {...proxmox} history={[]} />);
    expect(screen.getByText('Network Out total')).toBeInTheDocument();
    expect(screen.getByText('8 KB')).toBeInTheDocument();
    expect(screen.getByText('4 KB')).toBeInTheDocument();
    expect(screen.getByText('1d 0h 0m')).toBeInTheDocument();
    rerender(<VpsMonitoringTab {...proxmox} />);
    expect(screen.getAllByText('2 KB/s')).toHaveLength(2);
    expect(screen.getAllByText('17 B/s')).toHaveLength(2);
    expect(screen.getAllByText('Disk Write')).toHaveLength(2);
    expect(screen.queryByText(/IOPS/)).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
  });
});

describe('Monthly VM observations', () => {
  const readings = [
    { time: Date.UTC(2026, 2, 2) / 1000, cpu_total_percent: 200, net_in_bytes_per_second: 1024, net_out_bytes_per_second: 0, disk_blocks_written: 0.25 },
    { time: Date.UTC(2026, 2, 3) / 1000, cpu_total_percent: 100, net_in_bytes_per_second: 3072, net_out_bytes_per_second: 4, disk_blocks_written: 0.75 },
  ];
  const report = {
    month: '2026-03', start: '2026-03-01T00:00:00.000Z', end_exclusive: '2026-04-01T00:00:00.000Z', samples: readings,
  };
  const response = (data = report) => ({ ok: true, json: async () => ({ ok: true, data }) });
  const choose = (month: string) => fireEvent.change(screen.getByRole('combobox', { name: /Monitoring period/ }), { target: { value: month } });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-04-18T12:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('limits choices to prior UTC months in the VM lifetime and keeps history separate from current state', async () => {
    const fetcher = vi.fn().mockResolvedValue(response());
    vi.stubGlobal('fetch', fetcher);
    render(<VpsMonitoringTab {...props} server={{ ...server, created_at: '2026-02-15T09:00:00Z' }} />);
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['Current', '2026-03 · UTC', '2026-02 · UTC']);
    expect(fetcher).not.toHaveBeenCalled();
    choose('2026-03');
    expect(await screen.findByText(/Historical metrics · 2 samples/)).toBeInTheDocument();
    expect(fetcher).toHaveBeenCalledWith('/api/services/compute/vms/1/metrics-history?month=2026-03', expect.objectContaining({ cache: 'no-store' }));
    expect(screen.getByText(/Window from/)).toHaveTextContent('2026-03-01 00:00:00 UTC to 2026-04-01 00:00:00 UTC (exclusive)');
    expect(screen.getAllByText('Sample mean')).toHaveLength(4);
    expect(screen.getByText('150%')).toBeInTheDocument();
    expect(screen.getByText('0.5 blocks')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /Aggregate CPU history/ })).toBeInTheDocument();
    expect(screen.queryByText('System Status')).toBeNull();
    expect(screen.queryByText('CPU Usage')).toBeNull();
    choose('');
    expect(screen.getByText('CPU Usage')).toBeInTheDocument();
    expect(screen.queryByText('Sample mean')).toBeNull();
  });

  it('labels normalized historical data with the correct CPU and disk units', async () => {
    const data = { ...report, source: 'monitor', samples: [{
      time: readings[0].time, cpu_percent: 44, disk_iops: 2.25, net_in_bytes_per_second: 16, net_out_bytes_per_second: 12,
    }] };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, data }) }));
    const { container } = render(<VpsMonitoringTab {...props} />);
    choose('2026-03');
    expect(await screen.findByText('2.25 IOPS')).toBeInTheDocument();
    expect(screen.getByText('44%')).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/Aggregate CPU|blocks|NaN/);
  });

  it('handles empty, failed and retried monthly reads for stopped servers', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce({ ok: false, json: async () => ({ error: 'No access' }) })
      .mockResolvedValueOnce(response({ ...report, samples: [] })).mockResolvedValueOnce(response());
    vi.stubGlobal('fetch', fetcher);
    render(<VpsMonitoringTab {...props} isRunning={false} server={{ ...server, created_at: '2020-01-01T00:00:00Z' }} />);
    expect(screen.getAllByRole('option')).toHaveLength(4);
    choose('2026-03');
    expect(await screen.findByText('No access')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(/No complete samples/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Download CSV' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(/Historical metrics/)).toBeInTheDocument();
  });

  it('cancels the previous month and never mixes reports when the selected month changes', async () => {
    const february = {
      month: '2026-02', start: '2026-02-01T00:00:00.000Z', end_exclusive: '2026-03-01T00:00:00.000Z',
      samples: [{ ...readings[0], time: Date.UTC(2026, 1, 3) / 1000 }],
    };
    const fetcher = vi.fn().mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce(response(february));
    vi.stubGlobal('fetch', fetcher);
    render(<VpsMonitoringTab {...props} />);
    choose('2026-03');
    expect(screen.getByRole('status')).toHaveTextContent('Loading monthly metrics');
    choose('2026-02');
    expect(fetcher.mock.calls[0][1].signal.aborted).toBe(true);
    expect(await screen.findByText(/Window from/)).toHaveTextContent('2026-02-01');
    expect(screen.queryByText('System Status')).toBeNull();
  });

  it('exports the actual observations in UTC, including real zeroes and fractional values', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response()));
    const capture = vi.fn<(blob: Blob) => string>(() => 'blob:monthly');
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = capture;
      static revokeObjectURL = vi.fn();
    });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    render(<VpsMonitoringTab {...props} />);
    choose('2026-03');
    fireEvent.click(await screen.findByRole('button', { name: 'Download CSV' }));
    expect(click).toHaveBeenCalledTimes(1);
    const csv = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(capture.mock.calls[0][0]);
    });
    expect(csv.trim().split('\r\n')).toEqual([
      'time_utc,cpu_total_percent,net_in_bytes_per_second,net_out_bytes_per_second,disk_blocks_written',
      '2026-03-02T00:00:00.000Z,200,1024,0,0.25',
      '2026-03-03T00:00:00.000Z,100,3072,4,0.75',
    ]);
  });
});
