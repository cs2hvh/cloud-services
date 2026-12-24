import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VpsNetworkManager } from '@/app/dashboard/services/compute/vps/[id]/_components/vps-network-manager';
import type { ServerData } from '@/app/dashboard/services/compute/vps/[id]/_components/types';

const server = { id: 5, name: 'main', provider: 'linode' } as ServerData;
const inventory = { active: true, legacy: true, resources: [], loadBalancers: 0, pending: false, included: [] };
const result = (data: unknown) => ({ ok: true, json: async () => ({ data }) });

function show() {
  render(<VpsNetworkManager server={server} />);
  fireEvent.click(screen.getByRole('button', { name: 'Manage network resources' }));
}
afterEach(() => vi.unstubAllGlobals());

describe('Manage VM network resources', () => {
  it('hides writes without allowances and marks unavailable balancer counts', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(result({ ...inventory, loadBalancers: null })));
    show();
    await screen.findByText('Unavailable');
    expect(screen.getAllByText('No included allowance')).toHaveLength(8);
    expect(screen.queryAllByRole('button', { name: /Configure/ })).toHaveLength(0);
  });

  it('asks for a VM name and recovery acknowledgement before submitting', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(result({ ...inventory, included: ['private_ipv4'] }))
      .mockResolvedValueOnce(result({ confirmed: true })).mockResolvedValue(result(inventory));
    vi.stubGlobal('fetch', fetcher);
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Configure Private IPv4' }));
    const button = screen.getByRole('button', { name: 'Apply change' });
    expect(button).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: server.name } });
    expect(button).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(button);
    await screen.findByText(/Change confirmed/);
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({
      action: 'allocate', kind: 'private_ipv4', name: 'main', acknowledged: true,
    });
  });

  it('requires an upgrade preview and disables changes during pending review', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(result({ ...inventory, included: ['upgrade'] }))
      .mockResolvedValueOnce(result({ token: 'token', ip: '192.0.2.1' }))
      .mockResolvedValue(result({ ...inventory, included: ['upgrade'], pending: true })));
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Configure Interface upgrade' }));
    expect(screen.queryByRole('button', { name: 'Apply change' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Preview upgrade' }));
    await screen.findByText(/retaining 192.0.2.1/);
    expect(screen.getByRole('button', { name: 'Apply change' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh assignments' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Configure Interface upgrade' })).toBeDisabled());
  });

  it('lets users enter policy rules but requires reconfirmation after edits', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(result({ ...inventory, included: ['firewall'], managementPort: 22 })));
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Configure Dedicated firewall' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add inbound rule' }));
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.change(screen.getByLabelText('inbound address 1'), { target: { value: '0.0.0.0/0' } });
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    expect(screen.getByText(/first rule always allows TCP 22/)).toBeInTheDocument();
  });

  it('explains fixed slot order and submits a derived host without provider identifiers', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(result({
      ...inventory, included: ['vpc'], legacy: false,
      resources: [{ kind: 'vpc_link', state: 'active', key: 'vm-link', revision: 'r2', address: '10.89.4.0/24' }],
      editOptions: { address: '10.89.4.8', first: 'vpc', orderReason: 'Fixed creation order.', pinReason: 'Already preferred.', reason: null },
    })).mockResolvedValueOnce(result({ confirmed: true })).mockResolvedValue(result(inventory));
    vi.stubGlobal('fetch', fetcher);
    show();
    await screen.findByText('Fixed creation order.');
    expect(screen.queryByText('Swap secondary slots')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Change VPC address' }));
    fireEvent.change(screen.getByLabelText('New VPC host number'), { target: { value: '9' } });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: server.name } });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Apply change' }));
    await screen.findByText(/Change confirmed/);
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({
      action: 'set_vpc_address', current: '10.89.4.8', host: 9, key: 'vm-link', revision: 'r2', name: 'main', acknowledged: true,
    });
  });

  it('does not show pending firewall application as a completed change', async () => {
    const assignments = { ...inventory, managementPort: 22, included: ['firewall'],
      resources: [{ key: 'policy', revision: 'r4', kind: 'firewall', state: 'active', rules: { inbound: [], outbound: [] } }] };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(result(assignments))
      .mockResolvedValueOnce(result({ pending: true, confirmed: false })).mockResolvedValue(result(assignments)));
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Reapply firewall' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: server.name } });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Apply change' }));
    await screen.findByText(/Completion is pending/);
    expect(screen.queryByText(/Change confirmed/)).toBeNull();
  });
});
