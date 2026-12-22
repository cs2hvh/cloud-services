import { beforeEach, describe, expect, it, vi } from 'vitest';
import { manageFleet } from '@/lib/services/compute/fleet-management';
import { checkVmAlerts, maintenanceFor, recentCPU } from '@/lib/services/compute/alerts';
import type { SupabaseClient } from '@supabase/supabase-js';

const m = vi.hoisted(() => ({power:vi.fn(), from:vi.fn(), rpc:vi.fn(), log:vi.fn(), request:vi.fn(), pages:vi.fn()}));
vi.mock('@/lib/services/compute/providers/linode/power', () => ({linodePower:m.power}));
vi.mock('@/lib/services/linode/client', () => ({LinodeClient:{request:m.request,getAllPages:m.pages}}));
vi.mock('@/lib/supabase/server', () => ({createWorkerClient:async()=>({from:m.from, rpc:m.rpc})}));
vi.mock('@/lib/audit', () => ({AuditLogService:{create:m.log}}));

function chain(data:unknown) {
  return { data,error:null,select:vi.fn().mockReturnThis(),eq:vi.fn().mockReturnThis(),in:vi.fn().mockReturnThis(),
    or:vi.fn().mockReturnThis(),limit:vi.fn().mockReturnThis(),order:vi.fn().mockReturnThis(),
    is:vi.fn().mockReturnThis(),maybeSingle:vi.fn().mockResolvedValue({data}),update:vi.fn().mockReturnThis() };
}
const server = {id:1,linode_id:22,owner_id:'owner',provider:'linode',status:'running',name:'web',location:'East',
  cpu_cores:2,created_at:'2026-01-01T00:00:00Z'};
const target={id:1,name:'web'};
const power=(instances=[target],confirm=true)=>manageFleet(new Request('https://example.org/fleet',{
  method:'POST',body:JSON.stringify({operation:'power',action:'stop',instances,confirm}),
}),'member');

beforeEach(()=>{
  vi.clearAllMocks();
  m.log.mockResolvedValue({});
  m.power.mockResolvedValue({ok:true,pending:true,status:'running'});
});

describe('VM roles and fleet commands',()=>{
  it('blocks viewer requests and rechecks revoked access', async()=>{
    for(const grant of [{role:'viewer'},null]) {
      m.from.mockReturnValueOnce(chain(server)).mockReturnValueOnce(chain(grant));
      const response=await power();
      expect((await response.json()).data[0].outcome).toBe('failed');
    }
    expect(m.power).not.toHaveBeenCalled();
  });
  it('reports mixed results independently and audits a delegated operation',async()=>{
    m.from.mockReturnValueOnce(chain(server)).mockReturnValueOnce(chain(null)).mockReturnValueOnce(chain({role:'operator'}));
    const response=await power([target,{id:2,name:'db'}]);
    expect(response.status).toBe(202);
    expect((await response.json()).data.map((r:{outcome:string})=>r.outcome)).toEqual(['pending','failed']);
    expect(m.power).toHaveBeenCalledOnce();
    expect(m.log).toHaveBeenCalledWith(expect.objectContaining({user_id:'member',metadata:expect.objectContaining({delegated:true})}));
  });
  it('rejects duplicates, missing confirmation and oversized batches before making changes',async()=>{
    expect((await power([target,target])).status).toBe(400);
    expect((await power([target],false)).status).toBe(400);
    expect((await power(Array.from({length:13},(_,index)=>({id:index+1,name:'web'})))).status).toBe(400);
    expect(m.power).not.toHaveBeenCalled();
  });
  it('shares only the current owner’s summary, never the provider or billing fields',async()=>{
    m.from.mockReturnValueOnce(chain([{server_id:1,role:'viewer',owner_id:'owner'}, {server_id:2,role:'operator',owner_id:'old'}]))
      .mockReturnValueOnce(chain([server,{...server,id:2}]));
    const response=await manageFleet(new Request('https://example.org/fleet'),'member');
    expect((await response.json()).data).toEqual([{id:1,name:'web',status:'running',location:'East',role:'viewer'}]);
  });
});

describe('scheduled VM alerts',()=>{
  const now=Date.parse('2026-02-02T08:00:00Z');
  const cpu=[[now-600000,180],[now-300000,160],[now,170]];
  const event={entity:{type:'linode',id:22},status:'scheduled',when:'2026-02-03T03:00:00'};
  it('requires enough recent measurements and normalizes by core count',()=>{
    expect(recentCPU(cpu,2,now,0)).toBe(85);
    expect(recentCPU(cpu.slice(1),2,now,0)).toBeNull();
    expect(recentCPU(cpu,2,now+1200000,0)).toBeNull();
    expect(recentCPU(cpu,2,now,now-1000)).toBeNull();
  });
  it('filters unrelated and cancelled maintenance and drops provider content',()=>{
    const events=[event,{...event,status:'canceled'},{...event,entity:{type:'linode',id:23}}];
    expect(maintenanceFor(events,22,now)).toEqual([{
      key:'maintenance:2026-02-03T03:00:00.000Z',title:'Host maintenance',message:'Maintenance window · 2026-02-03 03:00 UTC.',
    }]);
  });
  it('uses bounded deduplication keys and ignores stale owners',async()=>{
    const rule={server_id:1,owner_id:'owner',maintenance:true,cpu_percent:80,transfer_gb:1};
    m.from.mockReturnValueOnce(chain([rule,{...rule,owner_id:'old'}])).mockReturnValueOnce(chain([server])).mockReturnValue(chain(null));
    m.rpc.mockResolvedValue({data:true});
    m.request.mockResolvedValueOnce({data:{cpu}}).mockResolvedValueOnce({used:1250000000});
    m.pages.mockResolvedValue([event]);
    const result=await checkVmAlerts({from:m.from,rpc:m.rpc} as unknown as SupabaseClient,now);
    expect(result).toEqual({checked:1,sent:3,failed:0,skipped:1});
    expect(m.rpc.mock.calls.map(args=>args[1].p_event_key)).toEqual(['maintenance:2026-02-03T03:00:00.000Z','cpu:2026-02-02T08','transfer:2026-02']);
  });
});
