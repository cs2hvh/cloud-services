import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NetworksWorkspace } from '@/components/dashboard/networking/networks/workspace';

vi.mock('next/link', () => ({ default: 'a' }));

const server = { id: 8, name: 'app-1', status: 'stopped', region: 'us-east', regionName: 'Newark',
  primary: '192.0.2.12', vpc: null, vlan: null, vlanGroup: 'f5d3', pending: false, eligible: ['vpc', 'vlan'] };
const network = { key: 'local-vpc', revision: 'rev1', cidr: '10.89.1.0/24', region: 'us-east', serverId: 8,
  label: 'Example network', pool: '10.89.0.0/16', subnets: [
    { key: 'local-vpc', label: 'Primary', cidr: '10.89.1.0/24', primary: true },
    { key: 'local-child', label: 'Analytics', cidr: '10.89.2.0/24', primary: false },
  ] };
const inventory = { networks: [network], servers: [server], incomplete: false };
const current = { serverId: 8, name: 'app-1', region: 'us-east', allowVpc: true, vpcFirewall: 'dedicated',
  access: true, blocked: false, network, vlanGroup: 'f5d3', link: null, vlan: null, legacy: false,
  adapters: [{ adapters: [{ kind: 'Public', addresses: ['192.0.2.12'], verified: true, ipv4: 'default', ipv6: 'default' }] }],
};
function fixture(detail: object = current, index: object = inventory) {
  const api = vi.fn(async (url: string, options?: RequestInit) => {
    if (options?.method === 'POST') return Response.json({ data: { confirmed: true } });
    return Response.json({ data: url.endsWith('/8') ? detail : index });
  });
  vi.stubGlobal('fetch', api);
  render(<NetworksWorkspace />);
  return api;
}
afterEach(() => { vi.unstubAllGlobals(); });

describe('private networks', () => {
  it('selects a registered subnet with exact confirmation and a dedicated firewall', async () => {
    const api = fixture();
    fireEvent.click(await screen.findByRole('button', { name: 'Attach VPC' }));
    expect(screen.getByText(/dedicated VPC firewall/)).toBeInTheDocument();
    const submit = screen.getByRole('button', { name: 'Confirm attach vpc' });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByRole('combobox', { name: /Subnet/ }), { target: { value: 'local-child' } });
    fireEvent.change(screen.getByRole('textbox', { name: /Enter the server name/ }), { target: { value: 'app-1' } });
    expect(submit).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(submit);
    expect(await screen.findByText(/confirmed for app-1/)).toBeInTheDocument();
    const writes = api.mock.calls.filter(([, options]) => options?.method === 'POST');
    expect(writes).toHaveLength(1);
    expect(JSON.parse(String(writes[0][1]?.body))).toEqual({
      action: 'attach_vpc', key: network.key, revision: 'rev1', subnet: 'local-child', name: server.name, acknowledged: true,
    });
  });

  it('blocks changes for a running VM and supplies the management link', async () => {
    const api = fixture({ ...current, access: false }, { ...inventory, servers: [{ ...server, status: 'running' }] });
    expect(await screen.findByText(/Stop the selected server/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Attach VPC' })).toBeDisabled();
    expect(screen.getByRole('link', { name: 'Manage server' })).toHaveAttribute('href', '/dashboard/services/compute/vps/8#networking');
    fireEvent.click(screen.getByRole('button', { name: 'VLANs' }));
    expect(screen.getByRole('button', { name: 'Join VLAN' })).toBeDisabled();
    expect(api.mock.calls.every(([, options]) => !options?.method)).toBe(true);
  });

  it('blocks modern attachment without a default or approved dedicated firewall', async () => {
    fixture({ ...current, attachmentIssue: 'The VPC firewall needs approval.' });
    expect(await screen.findByText('The VPC firewall needs approval.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Attach VPC' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Rename VPC' })).toBeEnabled();
  });

  it('requires a fresh revision and does not submit a stale selection', async () => {
    fixture({ ...current, network: { ...network, revision: 'rev2' } });
    expect(await screen.findByText(/networks changed/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Attach VPC' })).toBeDisabled();
  });

  it('detects duplicate subnet ranges before submitting', async () => {
    const api = fixture();
    fireEvent.click(await screen.findByRole('button', { name: 'Add subnet' }));
    fireEvent.change(screen.getByLabelText('Subnet block'), { target: { value: '1' } });
    expect(screen.getByText('That address is already assigned.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.mock.calls.filter(([,opts]) => opts?.method === 'POST')).toHaveLength(0);
  });

  it('shows interfaces and reports the route, address and edit eligibility separately', async () => {
    fixture({ ...current, link: { key: 'link', revision: 'rev' },
      edits: { address: '10.89.2.12', reason: null, pinReason: 'Already preferred', orderReason: 'Fixed order' } },
      { ...inventory, servers: [{ ...server, vpc: { key: network.key, subnet: 'local-child', cidr: '10.89.2.0/24' } }] });
    fireEvent.click(await screen.findByRole('button', { name: 'Interfaces' }));
    expect(screen.getByText('192.0.2.12')).toBeInTheDocument();
    expect(screen.getByText('10.89.2.12')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Change VPC address' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Prefer public route' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Reorder adapters' })).toBeDisabled();
  });

  it('stays local on an empty inventory', async () => {
    const api = fixture({}, { networks: [], servers: [], incomplete: false });
    expect(await screen.findByText('No eligible servers')).toBeInTheDocument();
    expect(api).toHaveBeenCalledOnce();
  });
});
