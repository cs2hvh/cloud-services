import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VpsInterfaces } from '@/app/dashboard/services/compute/vps/[id]/_components/vps-interfaces';
import type { ServerData } from '@/app/dashboard/services/compute/vps/[id]/_components/types';

const server = { id: 12, provider: 'linode' } as ServerData;
afterEach(() => vi.unstubAllGlobals());

describe('Interface inventory panel', () => {
  it('loads on demand, retries and distinguishes missing history from no interfaces', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({
      ok: true, json: async () => ({ ok: true, data: {
        mode: 'instance', groups: [{ profile: null, helper: true, adapters: [] }],
        historySupported: true, history: null, observedAt: '2026-01-01T00:00:00Z',
      } }),
    });
    vi.stubGlobal('fetch', fetcher);
    render(<VpsInterfaces server={server} />);
    expect(fetcher).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /interfaces and routing/i }));
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No interfaces assigned.')).toBeInTheDocument();
    expect(screen.getByText('Version history is unavailable.')).toBeInTheDocument();
    expect(fetcher).toHaveBeenCalledWith('/api/services/compute/vms/12/interfaces', expect.objectContaining({ cache: 'no-store' }));
  });

  it('omits the panel for other server types', () => {
    const { container } = render(<VpsInterfaces server={{ ...server, provider: 'proxmox' }} />);
    expect(container).toBeEmptyDOMElement();
  });
});
