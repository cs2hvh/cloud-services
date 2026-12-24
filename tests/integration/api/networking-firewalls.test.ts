import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as inventory } from '@/app/api/services/networking/firewalls/route';
import { GET, POST } from '@/app/api/services/networking/firewalls/[id]/route';
import { resourceName, type Context, type Item } from '@/lib/services/compute/providers/linode/network-registry';
import { firewallChange } from '@/lib/services/compute/providers/linode/firewall-actions';
import { compileRules, firewallPlan, savedPolicy } from '@/lib/services/networking/firewalls/operations';
import { firewallCommand, policySchema, type Policy, type Rule } from '@/lib/services/networking/firewalls/policy';

const m = vi.hoisted(() => ({
  user: vi.fn(), limit: vi.fn(), client: vi.fn(), request: vi.fn(), release: vi.fn(), claim: vi.fn(), audit: vi.fn(),
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => ({ auth: { getUser: m.user } }), createWorkerClient: m.client,
}));
vi.mock('@/lib/services/linode/client', () => ({ LinodeClient: { request: m.request } }));
vi.mock('@/lib/cooldown/userbased', () => ({ limitByUser: m.limit }));
vi.mock('@/lib/services/compute/mutation-lock', () => ({ acquireVmMutation: m.claim, VmLockError: class extends Error {} }));
vi.mock('@/lib/audit', () => ({ AuditLogService: { create: m.audit } }));

const owner = 'customer';
const key = '91ee8c1e-4474-4f07-8628-4f55becff562';
const admin = { management:'192.0.2.44/32', port:22, recovery_verified:true };
const rule: Rule = { label:'Allow HTTPS', protocol:'TCP', action:'ACCEPT', ports:'443', networks:['0.0.0.0/0','::/0'] };
const policy: Policy = { name:'Edge web', inbound_policy:'DROP', outbound_policy:'ACCEPT', inbound:[rule], outbound:[] };
const change = { acknowledged:true as const, name:'web-prod' };
const vm = { id:145, region:'us-east', tags:['panel','owner:customer'], interface_generation:'legacy_config', status:'offline' };
const server = { id:3, name:'web-prod', owner, status:'stopped', instance:145, region:'us-east', ip:'192.0.2.5' };
const target = { id:145, type:'linode' };
const path = '/linode/instances/145';
const metadata = (version:number,p:Policy=policy) => ({
  version, fingerprint:'digest'+version, type:'linode', target:145, management:admin.management,
  port:22, enabled:true, policy:p,
});
function record(): Item {
  return { id:key, server_id:3, instance_id:145, region:'us-east', owner_id:owner, kind:'firewall', state:'active',
    meta:metadata(1), provider_ref:'92', updated_at:'2026-12-20T00:00:00Z' };
}
const page = (data: unknown[]) => ({ page:1, pages:1, results:data.length, data });
const selection = (item: Item) => ({ key:item.id, revision:item.updated_at });
const params = { params:Promise.resolve({ id:'3' }) };
const req = (body?:unknown) => new Request('https://example.org/firewalls/3', body ? { method:'POST', body:JSON.stringify(body) } : undefined);
const writes = () => m.request.mock.calls.filter(([method])=>method!=='GET');

function install(items:Item[] = [], flags: Record<string, unknown> = {}) {
  const grant = { ...admin, ...flags };
  const tables:Record<string,Record<string,unknown>[]> = {
    servers:[{...server, owner_id:owner, provider:'linode', location:server.region, linode_id:145, billing_end:null, customer_delete_started_at:null}],
    compute_vm_network_allowances:[{server_id:3,owner_id:owner,kind:'firewall',included:true,config:grant}],
    compute_vm_network_resources:items,
  };
  const db = {
    from(table:string) {
      let rows = tables[table].slice();
      let patch:Record<string,unknown>|undefined;
      return {
        select(){ return this; }, order(){ return this; },
        eq(k:string,v:unknown) { rows=rows.filter(row=>row[k]===v);return this; },
        is(k:string,v:unknown){return this.eq(k,v);},
        neq(k:string,v:unknown) { rows=rows.filter(row=>row[k]!==v);return this; },
        not(k:string,_op:string,v:unknown) { return this.neq(k,v); },
        in(k:string,v:unknown[]){ rows=rows.filter(row=>v.includes(row[k]));return this; },
        insert(row:Record<string,unknown>){ tables[table].push(row);rows=[row];return this; },
        update(data:Record<string,unknown>){ patch=data;return this; },
        single(){ if(rows.length===1 && patch)Object.assign(rows[0],patch);return {data:rows.length===1?rows[0]:null}; },
        maybeSingle(){return this.single();},
        then(done:(v:unknown)=>void){ done({data:rows.map(row=>({...row})),count:rows.length}); },
      };
    },
  };
  m.client.mockReturnValue(db);
  const state = {
    status:'enabled', has:items.length>0, assigned:items.length>0, defaultId:null as number|null, foreign:false, timeout:false,
    fingerprint:'digest1', version:1, key, drift:false, vm:{...vm}, grant, tables,
    ctx:{db,server,path,vm,items,grants:{firewall:grant}} as unknown as Context,
  };
  let rules=compileRules(policy,admin);
  m.request.mockImplementation(async(method:string,url:string,body:Record<string,unknown>)=>{
    const u=url.split('?')[0];
    const binding=state.vm.interface_generation==='linode'?{type:'linode_interface',id:28,parent_entity:target}:target;
    const entities=state.assigned?[binding,...(state.foreign?[{type:'linode',id:300}]:[])]:[];
    const current=()=>({...rules,version:state.version,fingerprint:state.fingerprint});
    const firewall=()=>({id:92,label:resourceName(state.key),status:state.status,
      tags:['panel','owner:customer','vm-policy:'+state.key],entities,rules:current()});
    const base='/networking/firewalls';
    if(method==='GET'){
      if(u===path)return state.vm;
      if(u===path+'/configs')return page([{interfaces:[{purpose:'public'}]}]);
      if(u===path+'/interfaces')return {interfaces:[{id:28,public:{},firewall_id:state.assigned?92:null}]};
      if(u===path+'/firewalls')return page(state.assigned?[firewall()]:[]);
      if(u===base+'/settings')return {default_firewall_ids:{linode:state.defaultId,nodebalancer:null,public_interface:null,vpc_interface:null}};
      if(u===base+'/92/devices')return page(entities.map(entity=>({entity})));
      if(u===base+'/92'){if(!state.has)throw {status:404};return firewall();}
    }else{
      if(state.timeout)throw {status:504};
      if(method==='POST'&&u===base){
        state.key=String((body.tags as string[])[2]).slice('vm-policy:'.length);
        state.has=state.assigned=true;rules=body.rules as typeof rules;
        return firewall();
      }
      if(method==='PUT'&&u===base+'/92/rules'){
        rules=body as typeof rules;state.version++;state.fingerprint='digest'+state.version;
        return state.drift ? {...current(),fingerprint:'different'} : current();
      }
      if(method==='PUT'&&u===base+'/92'){state.status=String(body.status);return firewall();}
      if(method==='POST'&&u===path+'/firewalls/apply')return {};
      if(method==='DELETE'&&u===base+'/92'){state.has=state.assigned=false;return {};}
    }
    throw Error('unexpected request');
  });
  return state;
}
beforeEach(()=>{
  vi.resetAllMocks();
  m.user.mockResolvedValue({data:{user:{id:owner}}});
  m.limit.mockReturnValue({allowed:true});
  m.claim.mockResolvedValue({release:m.release});
  m.audit.mockResolvedValue({});
});
describe('Cloud firewall policy boundary',()=>{
  it('validates dual-stack networks and port grammar, preserves order and keeps the management exception first',()=>{
    const p = policySchema.parse({...policy,inbound:[
      {...rule,label:'Deny test host',action:'DROP',ports:'8000-8010, 443',networks:['192.0.2.18/32']},rule,
    ]});
    const compiled = compileRules(p,admin);
    expect(compiled.inbound.map(item=>item.label)).toEqual(['preserve-access','Deny test host','Allow HTTPS']);
    expect(compiled.inbound[2].addresses).toEqual({ipv4:['0.0.0.0/0'],ipv6:['::/0']});
    expect(compileRules({...policy,inbound:[{...rule,protocol:'ICMP',ports:''}]},admin).inbound[1]).not.toHaveProperty('ports');
    for(const bad of [{protocol:'ALL'}, {ports:'0'}, {ports:'080'}, {ports:'200-100'}, {ports:'65536'}, {ports:'1-1'},
      {ports:Array(16).fill(5).join(',')},{networks:['10.0.0.0/33']},{networks:['::/131']},{networks:['pl::vpcs:123']},
      {networks:['::1']},{label:'preserve-access'},{protocol:'256'},{ruleset:44}]){
      expect(policySchema.safeParse({...policy,inbound:[{...rule,...bad}]}).success).toBe(false);
    }
    expect(policySchema.safeParse({...policy,inbound:[rule,rule]}).success).toBe(false);
    expect(firewallCommand.safeParse({action:'create',...change,policy,firewall_id:44}).success).toBe(false);
  });
  it('cannot relax defaults or restrict core egress without the required operator approval',()=>{
    const open:Policy={...policy,inbound_policy:'ACCEPT'};
    expect(()=>compileRules(open,admin)).toThrow(/approval/);
    expect(compileRules(open,{...admin,allow_open_inbound:true}).inbound_policy).toBe('ACCEPT');
    const restricted:Policy={...policy,outbound_policy:'DROP'};
    expect(()=>compileRules(restricted,admin)).toThrow(/approval/);
    expect(compileRules(restricted,{...admin,allow_restricted_outbound:true}).outbound).toHaveLength(3);
    for(const [ports,net] of [['443','192.0.2.2/32'],['52-59','192.0.2.2/32'],['8080',admin.management],['8080','0.0.0.0/0']]){
      expect(()=>compileRules({...policy,outbound:[{...rule,action:'DROP',ports,networks:[net]}]},admin)).toThrow(/Outbound/);
    }
  });
  it('only exposes the caller’s machines, with no raw rules, provider IDs, tags, or management source',async()=>{
    const state=install([record()]);
    state.tables.servers.push({...state.tables.servers[0],owner_id:'another',name:'other-customer',id:4});
    const result=await (await inventory(req())).json();
    expect(result.data.machines).toHaveLength(1);
    expect(result.data.machines[0]).toMatchObject({id:3,included:true,policy:{name:'Edge web',inbound:1}});
    expect(JSON.stringify(result)).not.toMatch(/other-customer|192\.0\.2\.44|linode_id|provider_ref|digest1|0\.0\.0\.0/);
    expect(m.request).not.toHaveBeenCalled();
    const detail=await (await GET(req(),params)).json();
    expect(detail.data.verified).toBe(true);
    expect(detail.data.policy).toEqual(policy);
    expect(JSON.stringify(detail)).not.toMatch(/owner:customer|192\.0\.2\.44|provider_ref|digest1/);
  });
  it('blocks invalid IDs, unauthenticated requests, throttled users, wrong owners and missing confirmation',async()=>{
    install();
    m.user.mockResolvedValueOnce({data:{user:null}});
    expect((await GET(req(),params)).status).toBe(401);
    m.limit.mockReturnValueOnce({allowed:false});
    expect((await inventory(req())).status).toBe(429);
    expect((await GET(req(),{params:Promise.resolve({id:'0x3'})})).status).toBe(400);
    expect(m.client).not.toHaveBeenCalled();
    m.user.mockResolvedValueOnce({data:{user:{id:'another'}}});
    expect((await GET(req(),params)).status).toBe(404);
    expect((await POST(req({action:'create',policy,name:change.name}),params)).status).toBe(400);
    expect(m.request).not.toHaveBeenCalled();
  });
  it('creates on the verified public NIC, updates, restores an exact prior version, toggles and verifies deletion',async()=>{
    const items:Item[]=[];
    const state=install(items,{allow_disable:true});
    state.vm.interface_generation='linode';
    const submit=async(fields:Record<string,unknown>)=>POST(req({...change,...(items[0]?selection(items[0]):{}),...fields}),params);
    expect((await submit({action:'create',policy})).status).toBe(200);
    expect(writes()[0][2]).toMatchObject({devices:{linode_interfaces:[28]}});
    const updated={...policy,name:'API production',inbound:[{...rule,ports:'8443'}]};
    expect((await submit({action:'update',policy:updated})).status).toBe(200);
    expect(items[0].meta.history).toMatchObject([{version:1,policy}]);
    expect((await submit({action:'rollback',version:9})).status).toBe(409);
    expect((await submit({action:'rollback',version:1})).status).toBe(200);
    expect(savedPolicy(items[0])).toEqual(policy);
    expect((await submit({action:'disable'})).status).toBe(200);
    expect(state.status).toBe('disabled');
    expect((await submit({action:'enable'})).status).toBe(200);
    expect((await submit({action:'delete'})).status).toBe(200);
    expect(items[0].state).toBe('removed');
    expect(state.has).toBe(false);
    expect(writes()).toHaveLength(6);
    expect(writes().every(call=>call[3].retry===false)).toBe(true);
    expect(JSON.stringify(m.audit.mock.calls)).not.toContain(admin.management);
  });
  it('updates only the local display name when no rules change', async()=>{
    const rec=record();install([rec]);
    const command={action:'update',...selection(rec),...change,policy:{...policy,name:'New display name'}};
    expect((await POST(req(command),params)).status).toBe(200);
    expect(savedPolicy(rec)?.name).toBe('New display name');
    expect(writes()).toHaveLength(0);
  });
  it('does not allow a shared/default assignment, stale revision, online VM, unapproved disable or editor downgrade',async()=>{
    const rec=record();const state=install([rec]);
    const command={action:'delete',...selection(rec),...change};
    for(const field of ['foreign','default','online','stale','disable','changed']){
      state.foreign=field==='foreign';state.defaultId=field==='default'?92:null;
      state.vm.status=field==='online'?'running':'offline';
      state.fingerprint=field==='changed'?'other':'digest1';
      const response=await POST(req({...command,...(field==='stale'?{revision:'old'}:{}),...(field==='disable'?{action:'disable'}:{})}),params);
      expect(response.status).toBe(409);
    }
    await expect(firewallChange(state.ctx,key,'update',{inbound:[],outbound:[]},selection(rec))).rejects.toThrow(/advanced/);
    expect(writes()).toHaveLength(0);
  });
  it('rechecks the provider assignment after claiming the change',async()=>{
    const rec=record();const state=install([rec]);
    const plan=await firewallPlan(state.ctx,key,{action:'delete',...selection(rec),...change});
    state.foreign=true;
    await expect(plan.preflight!()).rejects.toThrow(/reconfirm/);
    expect(writes()).toHaveLength(0);
  });
  it.each(['timeout','drift'])('retains review on %s without replay',async mode=>{
    const rec=record();const state=install([rec]);
    state.timeout=mode==='timeout';state.drift=mode==='drift';
    const command={action:'update',policy:{...policy,inbound:[]},...selection(rec),...change};
    expect((await POST(req(command),params)).status).toBe(503);
    expect(m.release).not.toHaveBeenCalled();
    expect(rec.state).toBe('review');
    expect((await POST(req(command),params)).status).toBe(409);
    expect(writes()).toHaveLength(1);
  });
  it('marks reapplication pending and retains its short network lease',async()=>{
    const rec=record();install([rec]);
    const response=await POST(req({action:'reapply',...selection(rec),...change}),params);
    expect(response.status).toBe(202);
    expect(m.claim).toHaveBeenCalledWith(3,'network.firewall.apply',180);
    expect(m.release).not.toHaveBeenCalled();
    expect(writes()).toHaveLength(1);
  });
});
