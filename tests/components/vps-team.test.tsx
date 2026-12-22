import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FleetTools } from '@/app/dashboard/services/compute/vps/_components/fleet-tools';
import { AccessPanel } from '@/app/dashboard/services/compute/vps/[id]/_components/vm-access-panel';

const account = 'fe3ead49-deeb-4bdb-8d4a-ce5eb1887533';
const ok = (data: unknown) => ({ok:true,json:async()=>({data})});
afterEach(()=>vi.unstubAllGlobals());

describe('Team management',()=>{
  it('excludes viewers, requires confirmation and renders power results per VM',async()=>{
    const client=vi.fn().mockResolvedValueOnce(ok([
      { id:2,name:'private-db',role:'viewer',location:'East',status:'stopped' },
      { id:3,name:'web',role:'operator',location:'West',status:'stopped' },
    ])).mockResolvedValueOnce(ok([{id:3,outcome:'pending',message:'Awaiting confirmation.'}]));
    vi.stubGlobal('fetch',client);
    const refresh=vi.fn();
    render(<FleetTools owner={account} rows={[]} refresh={refresh} disabled={false}/>);
    fireEvent.click(screen.getByRole('button',{name:'Fleet tools'}));
    expect(await screen.findByRole('checkbox',{name:/private-db/})).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox',{name:/web/}));
    fireEvent.click(screen.getByText('Review 1 machine'));
    expect(client).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('Start 1 machine'));
    expect(await screen.findByText('Awaiting confirmation.')).toBeInTheDocument();
    expect(JSON.parse(client.mock.calls[1][1].body)).toEqual({operation:'power',action:'start',instances:[{id:3,name:'web'}],confirm:true});
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('can revoke an operator without changing other grants',async()=>{
    const client=vi.fn().mockResolvedValueOnce(ok({members:[{member_id:account,role:'operator'}],rule:null}))
      .mockResolvedValueOnce(ok({saved:true})).mockResolvedValue(ok({members:[],rule:null}));
    vi.stubGlobal('fetch',client);
    render(<AccessPanel id={7}/>);
    fireEvent.click(screen.getByText('Manage'));
    fireEvent.click(await screen.findByText('Revoke'));
    expect(await screen.findByText(/Only you/)).toBeInTheDocument();
    expect(JSON.parse(client.mock.calls[1][1].body)).toEqual({operation:'member',role:'remove',member_id:account,server_id:7,confirm:true});
  });

  it('stores thresholds and maintenance independently and reloads saved values',async()=>{
    const client=vi.fn().mockResolvedValueOnce(ok({members:[],rule:null}))
      .mockResolvedValueOnce(ok({saved:true})).mockResolvedValue(ok({members:[],rule:{cpu_percent:85,maintenance:true}}));
    vi.stubGlobal('fetch',client);
    render(<AccessPanel alerts id={9}/>);
    fireEvent.click(screen.getByText('Manage'));
    fireEvent.change(await screen.findByLabelText(/Average CPU/),{target:{value:'85'}});
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByText('Save alerts'));
    await waitFor(()=>expect(client).toHaveBeenCalledTimes(3));
    expect(await screen.findByText(/Waiting for the first check/)).toBeInTheDocument();
    expect(JSON.parse(client.mock.calls[1][1].body)).toEqual({operation:'alerts',cpu_percent:85,transfer_gb:null,maintenance:true,server_id:9});
  });
});
