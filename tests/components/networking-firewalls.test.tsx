import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Firewalls from '@/components/dashboard/firewall/new';
import { FirewallEditor } from '@/components/dashboard/firewall/editor';
import type { Detail, Policy } from '@/lib/services/networking/firewalls/policy';

vi.mock('next/link', () => ({ default: 'a' }));
const vm = { id: 5, name: 'customer-api', status:'stopped', region:'us-east', included:true, policy:null };
const detail:Detail = {
  machine:vm, stopped:true, verified:true, restore:false, target:'Public interface', blocked:null, policy:null, history:[],
  capabilities:{ managementPort:22, allowDisable:false, allowOpenInbound:false, allowRestrictedOutbound:false },
};
const policy:Policy = { name:'Public access', inbound_policy:'DROP', outbound_policy:'ACCEPT', inbound:[], outbound:[] };
const active = { key:'91ee8c1e-4474-4f07-8628-4f55becff562', revision:'2026-01-01', name:policy.name,
  version:3, state:'active' as const, enabled:true, inbound:0, outbound:0, target:'Public interface' as const };
const result = (data:unknown) => ({ ok:true, status:200, json:async()=>({data}) });
const button=(name:string)=>screen.getByRole('button',{name});
function dialog(container: HTMLElement) {
  const element = container.querySelector('dialog')!;
  element.showModal = ()=>element.setAttribute('open','');
  element.close = ()=>element.removeAttribute('open');
  return element;
}
afterEach(()=>vi.unstubAllGlobals());

describe('Dedicated cloud firewalls',()=>{
  it('lists registered and eligible machines and filters on name, region and status',async()=>{
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue(result({ machines:[
      vm,{...vm,id:2,name:'worker',region:'eu-west',policy:active},
    ] })));
    render(<Firewalls/>);
    expect(await screen.findByRole('link',{name:'Configure'})).toHaveAttribute('href','/dashboard/services/firewall/5');
    fireEvent.click(button('Enabled'));
    expect(screen.getByRole('link',{name:'Manage'})).toHaveAttribute('href','/dashboard/services/firewall/2');
    expect(screen.queryByRole('link',{name:'Configure'})).toBeNull();
    fireEvent.change(screen.getByRole('searchbox'),{target:{value:'us-east'}});
    expect(screen.getByText('No matches for this filter.')).toBeInTheDocument();
    fireEvent.click(button('Clear filters'));
    expect(screen.getByRole('link',{name:'Manage'})).toBeInTheDocument();
  });

  it('retains rule ordering, requires confirmation and sends one replacement without provider references',async()=>{
    const fetcher=vi.fn().mockResolvedValueOnce(result(detail)).mockResolvedValueOnce(result({ confirmed:true }))
      .mockResolvedValue(result({...detail,machine:{...vm,policy:active},policy}));
    vi.stubGlobal('fetch',fetcher);
    const {container}=render(<FirewallEditor id={5}/>);
    await screen.findByText(/Management · TCP 22/);
    dialog(container);
    expect(screen.getByRole('combobox',{name:'Inbound default'}).querySelector('option[value=ACCEPT]')).toBeDisabled();
    const presets=screen.getByRole('combobox',{name:'Inbound preset'});
    fireEvent.change(presets,{target:{value:'HTTP'}});
    fireEvent.change(presets,{target:{value:'HTTPS'}});
    fireEvent.click(button('Move Inbound rule 2 up'));
    fireEvent.click(button('Review firewall'));
    expect(button('Create firewall')).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Confirm VM name'),{target:{value:vm.name}});
    expect(button('Create firewall')).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    expect(button('Create firewall')).toBeEnabled();
    fireEvent.click(button('Create firewall'));
    await waitFor(()=>expect(fetcher).toHaveBeenCalledTimes(3));
    const body=JSON.parse(fetcher.mock.calls[1][1].body);
    expect(body.action).toBe('create');
    expect(body.policy.inbound.map((r:{ports:string})=>r.ports)).toEqual(['443','80']);
    expect(body).not.toHaveProperty('firewall_id');
    expect(JSON.stringify(body)).not.toContain('preserve-access');
    expect(screen.getByRole('status')).toHaveTextContent('verified');
  });

  it('blocks writes for running VMs and displays earlier versions read-only',async()=>{
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue(result({
      ...detail,stopped:false,machine:{...vm,status:'running',policy:active},policy,
      history:[{version:1,updated:active.revision,policy}],
    })));
    render(<FirewallEditor id={5}/>);
    expect(await screen.findByText(/Read only while/)).toHaveAttribute('role','status');
    expect(screen.queryByText('Add inbound rule')).toBeNull();
    expect(screen.queryByText('Delete firewall')).toBeNull();
    fireEvent.click(button('Preview version 1'));
    expect(button('Restore version 1')).toBeDisabled();
  });
  it('imports only supported policy JSON into a local draft without provider submissions', async()=>{
    const fetcher=vi.fn().mockResolvedValue(result(detail));
    vi.stubGlobal('fetch',fetcher);
    render(<FirewallEditor id={5}/>);
    fireEvent.click(await screen.findByText('Import or export rules'));
    const paste = screen.getByLabelText('Paste firewall JSON');
    fireEvent.change(paste,{target:{value:JSON.stringify({...policy,firewall_id:45})}});
    fireEvent.click(button('Load as draft'));
    expect(screen.getByRole('alert')).toHaveTextContent('Invalid policy');
    fireEvent.change(paste,{target:{value:JSON.stringify({...policy,name:'Imported web'})}});
    fireEvent.click(button('Load as draft'));
    expect(screen.getByLabelText('Policy name')).toHaveValue('Imported web');
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it('does not render an unverified assignment as an empty editable policy', async()=>{
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue(result({...detail,verified:false,blocked:'Operator review required.'})));
    render(<FirewallEditor id={5}/>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Operator review required.');
    expect(screen.queryByText('Review firewall')).toBeNull();
    expect(screen.queryByText('Delete firewall')).toBeNull();
  });
});
