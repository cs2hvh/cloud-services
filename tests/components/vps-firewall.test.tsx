import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { VpsFirewall } from '@/app/dashboard/services/compute/vps/[id]/_components/vps-firewall';
import type { ServerData } from '@/app/dashboard/services/compute/vps/[id]/_components/types';

const server = { id: 72, provider: 'linode' } as ServerData;
const summary = { status: 'Enabled', inbound: 'Drop', outbound: 'Allow', ruleCount: 1 };
const reply = (data: unknown[]) => ({ ok: true, json: async () => ({ ok: true, data }) });

afterEach(() => vi.unstubAllGlobals());

describe('VM firewall panel', () => {
  it('shows no simulated change controls and explains restricted rule views', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply([{ ...summary, scope: 'shared', details: null }])));
    render(<VpsFirewall server={server} />);
    expect(await screen.findByText(/hidden for shared policies/)).toBeInTheDocument();
    expect(screen.getByText('Default inbound')).toBeInTheDocument();
    expect(screen.queryByText(/Inspect rules/)).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });

  it('retries a failed read, expands dedicated policy details and updates on refresh', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce(reply([{ ...summary, scope: 'dedicated', details: {
        version: 2, inbound: [{ kind: 'rule', action: 'Allow', protocol: 'TCP', ports: '443', scope: 'All IPv4' }], outbound: [],
      } }])).mockResolvedValueOnce(reply([]));
    vi.stubGlobal('fetch', fetcher);
    render(<VpsFirewall server={server} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry firewall' }));
    fireEvent.click(await screen.findByText(/Inspect rules/));
    expect(screen.getByText('Ports 443')).toBeVisible();
    expect(screen.getByText(/Source · All IPv4/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh firewall' }));
    expect(await screen.findByText(/No attached firewall/)).toBeInTheDocument();
    expect(fetcher.mock.calls.every(([url]) => url === '/api/services/compute/vms/72/firewall')).toBe(true);
  });
});
