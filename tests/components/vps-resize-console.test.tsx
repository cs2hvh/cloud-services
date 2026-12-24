import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { VpsResizeSection } from '@/app/dashboard/services/compute/vps/[id]/_components/vps-resize-section';
import { VpsConsoleTab } from '@/app/dashboard/services/compute/vps/[id]/_components/vps-console-tab';
import type { ServerData } from '@/app/dashboard/services/compute/vps/[id]/_components/types';

type Viewer = { wsUrl: string; onDisconnect: (clean: boolean, reason?: string) => void };
// Exercise session handling without importing either browser socket client.
vi.mock('next/dynamic', () => ({
  default: () => ({ wsUrl, onDisconnect }: Viewer) => wsUrl.startsWith('wss://')
    ? <button onClick={() => onDisconnect(false, 'Expired token PRIVATE')}>Expire serial session</button>
    : <button onClick={() => onDisconnect(false, 'PRIVATE')}>Disconnect display</button>,
}));

const server: ServerData = {
  id: 8, provider: 'linode', linode_id: 55, name: 'web', vmid: null, node: null, location: 'us-east',
  cpu_cores: 2, memory_mb: 4096, disk_gb: 80, status: 'running', ip: '', os: 'Debian', billing_start: null,
  created_at: '2026-02-01T00:00:00Z', hourly_cost: 0.035, details: { linode: { backups_enabled: true } },
};
const plan = {
  slug: 'linode:g6-standard-4', name: 'Linode 8 GB', tier: 'shared', vcpu: 4, memoryMB: 8192, diskGB: 160,
  hourlyUSD: 0.07425, monthlyUSD: 53.46, isCurrent: false, fits: true,
};
const options = {
  current: { tier: 'shared', memoryMB: 4096, diskGB: 80, vcpu: 2 },
  plans: [
    plan, { ...plan, name: 'Limited', slug: 'limited', fits: false, reason: 'Backup pricing is unavailable for this plan' },
    { ...plan, name: 'Smaller', slug: 'small', diskGB: 40 }, { ...plan, name: 'Unpriced', slug: 'free', hourlyUSD: 0 },
  ],
};
const response = (body: object, status = 200) => ({ ok: status < 400, status, json: async () => ({ ok: status < 400, ...body }) });

afterEach(() => vi.unstubAllGlobals());

describe('Resize controls', () => {
  it('shows the exact resize family and generation and blocks unknown capacity', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({ ...options, plans: [
      plan,
      { ...plan, name: 'High Memory 32 GB', slug: 'high', class: 'highmem', generation: 'G7', available: true },
      { ...plan, name: 'Premium 8 GB', slug: 'premium', class: 'premium', generation: 'G7', available: null },
      { ...plan, name: 'G8 Dedicated 8x4', slug: 'cpu', class: 'dedicated', tier: 'dedicated', generation: 'G8', available: true },
    ] })));
    render(<VpsResizeSection server={server} />);
    fireEvent.click(await screen.findByRole('button', { name: 'High Memory' }));
    expect(screen.getByRole('button', { name: /G7 High Memory 32 GB/ })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Premium CPU' }));
    expect(screen.getByRole('button', { name: /G7 Premium 8 GB/ })).toBeDisabled();
    expect(screen.getByText('Capacity unconfirmed')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dedicated CPU' }));
    expect(screen.getByRole('button', { name: /^G8 Dedicated 8x4/ })).toBeEnabled();
  });

  it('quotes the backup-inclusive rate once and confirms a running resize without submitting a power action', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(response(options)).mockResolvedValueOnce(response({ status: 'resizing' }, 202));
    vi.stubGlobal('fetch', fetcher);
    const refresh = vi.fn();
    const { container } = render(<VpsResizeSection server={server} onRefresh={refresh} />);
    const choice = await screen.findByRole('button', { name: /Standard 8 GB/ });
    expect(choice).toHaveTextContent('$53.46/month');
    expect(choice).toHaveTextContent('$0.07425/hour');
    expect(screen.getByText(/include your backup subscription/)).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/linode|nanode|\$\$/i);
    for (const label of [/Limited/, /Smaller/, /Unpriced/]) expect(screen.getByRole('button', { name: label })).toBeDisabled();
    fireEvent.click(choice);
    expect(screen.getByText(/Expect downtime/)).toHaveTextContent('80 GB to 160 GB');
    expect(screen.getByText(/including backups/)).toHaveTextContent('$0.07425/hour');
    const submit = screen.getByRole('button', { name: 'Confirm resize' });
    expect(submit).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    expect(fetcher).toHaveBeenCalledTimes(1);
    fireEvent.click(submit);
    expect(await screen.findByText(/Resize requested/)).toBeInTheDocument();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[1][0]).toBe('/api/services/compute/vms/8/resize');
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ planSlug: plan.slug });
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('clears confirmation when switching tiers or changing the quoted subscription', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(options)));
    const { rerender } = render(<VpsResizeSection server={{ ...server, status: 'stopped' }} />);
    fireEvent.click(await screen.findByRole('button', { name: /Standard 8 GB/ }));
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Dedicated CPU' }));
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Shared CPU' }));
    fireEvent.click(screen.getByRole('button', { name: /Standard 8 GB/ }));
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    rerender(<VpsResizeSection server={{ ...server, status: 'stopped', details: null }} />);
    await screen.findByRole('button', { name: /Standard 8 GB/ });
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('requires a separate shutdown on legacy machines and waits for observed state after 202', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(response({ status: 'running', pending: true }, 202))
      .mockResolvedValueOnce(response(options));
    vi.stubGlobal('fetch', fetcher);
    const legacy = { ...server, provider: 'proxmox' as const, details: null };
    const { rerender } = render(<VpsResizeSection server={legacy} />);
    const stop = screen.getByRole('button', { name: 'Stop server' });
    expect(stop).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(stop);
    expect(await screen.findByText(/Waiting for the server to stop/)).toBeInTheDocument();
    expect(fetcher.mock.calls[0][0]).toBe('/api/services/compute/vms/power');
    expect(screen.queryByRole('button', { name: 'Stop server' })).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
    rerender(<VpsResizeSection server={{ ...legacy, status: 'stopped' }} />);
    expect(await screen.findByRole('button', { name: /Standard 8 GB/ })).toBeEnabled();
  });

  it('keeps suspended VMs read-only and handles request errors without rendering raw provider text', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(response(options))
      .mockResolvedValueOnce(response({ error: 'Linode PRIVATE' }, 409));
    vi.stubGlobal('fetch', fetcher);
    const { rerender } = render(<VpsResizeSection server={{ ...server, status: 'suspended' }} />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
    rerender(<VpsResizeSection server={server} />);
    fireEvent.click(await screen.findByRole('button', { name: /Standard 8 GB/ }));
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm resize' }));
    expect(await screen.findByRole('alert')).not.toHaveTextContent('PRIVATE');
    expect(screen.getByRole('button', { name: 'Confirm resize' })).toBeDisabled();
  });
});

describe('Console controls', () => {
  const props = {
    server, isRunning: true, consoleState: 'idle' as const,
    consoleLishUrl: null, consoleWsPath: null, consoleVncPassword: null, consoleError: null,
  };

  it('only requests a session on demand and avoids assuming compatible guest access', () => {
    const launch = vi.fn();
    const { rerender, container } = render(<VpsConsoleTab {...props} onLaunchConsole={launch} />);
    expect(container.textContent).not.toMatch(/all operating systems|SSH key|VNC|10 minutes/i);
    fireEvent.click(screen.getByRole('button', { name: 'Launch Console' }));
    expect(launch).toHaveBeenCalledOnce();
    rerender(<VpsConsoleTab {...props} consoleState="loading" onLaunchConsole={launch} />);
    expect(screen.getByRole('status')).toHaveTextContent(/Requesting/);
    rerender(<VpsConsoleTab {...props} isRunning={false} onLaunchConsole={launch} />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('requests fresh credentials after expiration and never prints session details', () => {
    const launch = vi.fn();
    const { container } = render(<VpsConsoleTab {...props} onLaunchConsole={launch} consoleState="ready" consoleLishUrl="wss://example.org/session?token=PRIVATE" />);
    fireEvent.click(screen.getByRole('button', { name: 'Expire serial session' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Console session expired');
    expect(container.textContent).not.toMatch(/PRIVATE/);
    fireEvent.click(screen.getByRole('button', { name: 'Start new session' }));
    expect(launch).toHaveBeenCalledOnce();
  });

  it('does not fall through to the wrong viewer on missing or failed session data', async () => {
    const launch = vi.fn();
    const { rerender } = render(<VpsConsoleTab {...props} onLaunchConsole={launch} consoleState="ready" consoleWsPath="/ws/vnc?token=PRIVATE" />);
    expect(screen.queryByText('Disconnect display')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(launch).toHaveBeenCalledOnce();
    rerender(<VpsConsoleTab {...props} onLaunchConsole={launch} consoleState="error" consoleError="PRIVATE" />);
    expect(screen.getByRole('alert')).not.toHaveTextContent('PRIVATE');
    rerender(<VpsConsoleTab {...props} server={{ ...server, provider: 'proxmox' }} onLaunchConsole={launch} consoleState="ready" consoleWsPath="/ws/vnc?token=PRIVATE" />);
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect display' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Console connection lost'));
  });
});
