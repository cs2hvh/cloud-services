import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActivityTab, ServerPreferences, ReverseDNS } from '@/app/dashboard/services/compute/vps/[id]/_components/vm-controls';
import type { ServerData } from '@/app/dashboard/services/compute/vps/[id]/_components/types';

const server = { id: 3, provider: 'linode', status: 'running' } as ServerData;
const saved = { tags: ['web'], watchdog: false, maintenance: 'restart',
  backups: { enabled: true, day: 'Monday', window: 'W6' } };
const reply = (data: unknown) => ({ ok: true, json: async () => ({ data }) });
afterEach(() => vi.unstubAllGlobals());

describe('server operations', () => {
  it('loads the current settings and submits only the selected preference', async () => {
    const client = vi.fn().mockResolvedValueOnce(reply(saved))
      .mockResolvedValueOnce(reply({saved: true})).mockResolvedValue(reply({...saved,watchdog:true}));
    vi.stubGlobal('fetch', client);
    render(<ServerPreferences server={server} />);
    fireEvent.click(await screen.findByRole('switch', { name:'Automatic restart' }));
    expect(await screen.findByRole('switch', { checked: true })).toBeInTheDocument();
    expect(JSON.parse(client.mock.calls[1][1].body)).toEqual({action:'watchdog', enabled:true});
  });

  it('preserves a two-hour UTC backup window when changing the retention day', async () => {
    const client = vi.fn().mockResolvedValueOnce(reply(saved))
      .mockResolvedValueOnce(reply({saved:true})).mockResolvedValue(reply({...saved, backups:{...saved.backups,day:'Thursday'}}));
    vi.stubGlobal('fetch', client);
    render(<ServerPreferences server={server} schedule />);
    fireEvent.change(await screen.findByRole('combobox',{name:'Retention day'}),{target:{value:'Thursday'}});
    fireEvent.click(screen.getByRole('button',{name:'Save schedule'}));
    await waitFor(() => expect(client).toHaveBeenCalledTimes(3));
    expect(JSON.parse(client.mock.calls[1][1].body)).toEqual({action:'schedule',day:'Thursday',window:'W6'});
  });

  it('keeps reverse DNS editable when the record cannot be confirmed', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ok:false,json:async()=>({message:'Could not verify the record.'})}));
    const refresh=vi.fn();
    render(<ReverseDNS address="203.0.113.4" value={null} id={3} refresh={refresh}/>);
    fireEvent.click(screen.getByText('Edit reverse DNS'));
    fireEvent.change(screen.getByRole('textbox'),{target:{value:'server.example.org'}});
    fireEvent.click(screen.getByRole('button',{name:'Save'}));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not verify');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('filters the CSV export together with the table', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply([
      { action:'Restart', status:'finished', created:'2026-08-03T10:00:00Z' },
      { action:'Resize', status:'failed', created:'2026-08-03T11:00:00Z' },
    ])));
    render(<ActivityTab server={server}/>);
    await screen.findByText('Restart');
    fireEvent.change(screen.getByRole('combobox'),{target:{value:'failed'}});
    expect(screen.queryByText('Restart')).toBeNull();
    expect(screen.getByRole('link')).toHaveAttribute('href',expect.stringContaining('Resize'));
    expect(screen.getByRole('link').getAttribute('href')).not.toContain('Restart');
  });
});
