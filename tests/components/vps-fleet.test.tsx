import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import VPSPage from '@/app/dashboard/services/compute/vps/page';
import { emptyFilters, estimateLabel, inventoryCsv, loadFleet, regionName, summary, visibleRows, type FleetRow } from '@/app/dashboard/services/compute/vps/_components/fleet';

const mocks = vi.hoisted(() => ({
  query: vi.fn(), eq: vi.fn(), lt: vi.fn(), confirm: vi.fn(), info: vi.fn(), api: vi.fn(),
}));
vi.mock('next/link', () => ({ default: 'a' }));
vi.mock('sonner', () => ({ toast: { info: mocks.info, error: vi.fn(), success: vi.fn() } }));
vi.mock('@/app/dashboard/provider', () => ({ useSession: () => ({ user: { id: 'mine' } }) }));
vi.mock('@/components/ui/confirm', () => ({ useConfirm: () => mocks.confirm }));
vi.mock('@/components/ui/region-flag', () => ({ RegionFlag: () => null }));
vi.mock('@/components/dashboard/compute/vps/os-icons', () => ({ OsImg: () => null }));
vi.mock('@/components/ui/dropdown-menu', () => {
  const wrap = ({ children }: PropsWithChildren) => <>{children}</>;
  return {
    DropdownMenu: wrap, DropdownMenuTrigger: wrap, DropdownMenuContent: wrap, DropdownMenuSeparator: () => null,
    DropdownMenuItem: ({ children, onSelect, disabled, asChild }: PropsWithChildren<{
      onSelect?: () => void; disabled?: boolean; asChild?: boolean;
    }>) => asChild ? children : <button type="button" disabled={disabled} onClick={onSelect}>{children}</button>,
  };
});
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: () => ({
      select: vi.fn().mockReturnThis(), eq: mocks.eq.mockReturnThis(), or: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(), lt: mocks.lt.mockReturnThis(), returns: mocks.query,
    }),
    channel: () => ({ on: vi.fn().mockReturnThis(), subscribe: vi.fn().mockReturnThis() }),
    removeChannel: vi.fn(),
  }),
}));
import { createClient } from '@/lib/supabase/client';

function vm(id: number, overrides?: Partial<FleetRow>): FleetRow {
  return {
    id, name: 'node-' + id, provider: 'linode', ip: '192.0.2.' + id, os: 'Debian',
    cpu_cores: 2, memory_mb: 1024, disk_gb: 30, status: 'running', hourly_cost: '0.02',
    created_at: '2026-01-01T00:00:00Z', location: 'us-ord', region_label: 'Chicago, IL',
    plan_slug: 'linode:g6-standard-1', tier: 'shared', backups: 'false', stage: null, progress: null, ...overrides,
  };
}

describe('VM fleet', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.query.mockReset();
    vi.stubGlobal('fetch', mocks.api);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('seeks beyond the provider page size and refuses incomplete reads', async () => {
    mocks.query.mockResolvedValueOnce({ data: [vm(3), vm(2)], count: 3 }).mockResolvedValueOnce({ data: [vm(1)], count: 1 });
    expect(await loadFleet(createClient(), 'mine')).toHaveLength(3);
    expect(mocks.eq).toHaveBeenCalledWith('owner_id', 'mine');
    expect(mocks.lt).toHaveBeenCalledWith('id', 2);
    mocks.query.mockResolvedValueOnce({ data: [vm(3)], count: 3 }).mockResolvedValueOnce({ data: null, error: {} });
    await expect(loadFleet(createClient(), 'mine')).rejects.toThrow();
  });

  it('includes stopped VMs in the estimate, excludes failed ones and surfaces missing rates', () => {
    const rows = [vm(1), vm(2, { status: 'stopped' }), vm(3, { status: 'failed' })];
    expect(summary(rows)).toMatchObject({ cores: 4, ram: 2048, storage: 60, hourly: 0.04, running: 1, stopped: 1 });
    expect(estimateLabel(summary(rows).hourly)).toBe('$28.80');
    expect(summary([vm(1, { hourly_cost: null })]).hourly).toBeNull();
  });

  it('uses saved region names and applies filters before sorting unknown rates last', () => {
    const other = vm(1, { region_label: 'Los Angeles, CA', location: 'us-lax' });
    expect(regionName(other, new Map())).toBe('Los Angeles, CA');
    const rows = [vm(3, { hourly_cost: null }), vm(2), other];
    const filters = { ...emptyFilters, region: 'Chicago, IL', text: 'DEBIAN g6-standard', backups: 'false' };
    expect(visibleRows(rows, new Map(), filters, 'high').map(v => v.id)).toEqual([2, 3]);
  });

  it('exports every matching record with quoted text and customer-facing plan names', () => {
    const rows = Array.from({ length: 12 }, (_, i) => vm(i + 1));
    rows[0].name = '=test,"sample"';
    const csv = inventoryCsv(rows, new Map());
    expect(csv.split('\r\n')).toHaveLength(13);
    expect(csv).toContain("'=test," + '""sample""');
    expect(csv).toContain('"Chicago, IL"');
    expect(csv).not.toMatch(/linode/i);
  });

  it('supports keyboard search, pagination and filter reset without provider labels', async () => {
    mocks.query.mockResolvedValue({ data: Array.from({ length: 11 }, (_, i) => vm(i + 1)), count: 11 });
    render(<VPSPage />);
    await screen.findByText('node-11');
    expect(screen.queryByText('node-1')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(screen.getByText('node-1')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: '/' });
    const box = screen.getByRole('searchbox');
    expect(box).toHaveFocus();
    fireEvent.change(box, { target: { value: 'node-7' } });
    expect(screen.getByText('node-7')).toHaveAttribute('href', '/dashboard/services/compute/vps/7');
    expect(document.body.textContent).not.toMatch(/linode|proxmox/i);
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(screen.getByText('node-11')).toBeInTheDocument();
  });

  it('keeps status shortcuts and the compact status menu in sync with search', async () => {
    mocks.query.mockResolvedValue({ data: [vm(1, { status: 'running' }), vm(2, { status: 'stopped' })], count: 2 });
    render(<VPSPage />);
    await screen.findByText('node-1');
    const shortcut = screen.getByRole('button', { name: /Stopped 1/ });
    fireEvent.click(shortcut);
    expect(shortcut).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByText('node-1')).toBeNull();
    expect(screen.getByText('node-2')).toBeInTheDocument();
    const menu = screen.getByRole('combobox', { name: 'Status' });
    expect(menu).toHaveValue('stopped');
    fireEvent.change(menu, { target: { value: 'running' } });
    expect(shortcut).toHaveAttribute('aria-pressed', 'false');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'node-2' } });
    expect(screen.getByText('No matching machines')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(screen.getByText('node-1')).toBeInTheDocument();
    expect(screen.getByText('node-2')).toBeInTheDocument();
  });

  it('distinguishes a failed read from an empty account and retries', async () => {
    mocks.query.mockResolvedValueOnce({ error: new Error() }).mockResolvedValue({ data: [], count: 0 });
    render(<VPSPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn’t load/i);
    expect(screen.queryByText('Create your first virtual machine')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText('Create your first virtual machine');
  });

  it('keeps deletion behind confirmation and pending power results unconfirmed', async () => {
    mocks.query.mockResolvedValue({ data: [vm(2)], count: 1 });
    mocks.confirm.mockResolvedValue(false);
    mocks.api.mockResolvedValue({ ok: true, status: 202, json: async () => ({ ok: true, pending: true }) });
    render(<VPSPage />);
    fireEvent.click(await screen.findByText('Delete'));
    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(mocks.api).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Shut down'));
    await waitFor(() => expect(mocks.info).toHaveBeenCalledWith(expect.stringContaining('Awaiting confirmation')));
    expect(mocks.api).toHaveBeenCalledWith('/api/services/compute/vms/power', expect.objectContaining({
      body: JSON.stringify({ serverId: 2, action: 'stop' }),
    }));
    expect(screen.getByText('Running', { selector: 'span' })).toBeInTheDocument();
  });
});
