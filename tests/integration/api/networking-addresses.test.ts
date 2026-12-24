import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Context, Item } from "@/lib/services/compute/providers/linode/network-registry";
import { addressPlan } from "@/lib/services/networking/addresses/operations";
import { addressIndex, safeAddress } from "@/lib/services/networking/addresses/inventory";
import { addressCommand } from "@/lib/services/networking/addresses/schema";
import { sharePlan, unsharePlan, moveAddress } from "@/lib/services/networking/addresses/pairs";
import { addresses } from "@/lib/services/networking/addresses/service";
import { GET } from "@/app/api/services/networking/addresses/route";

const mocks = vi.hoisted(() => ({
  read: vi.fn(), from: vi.fn(), rpc: vi.fn(), lease: vi.fn(), unlock: vi.fn(), audit: vi.fn(),
  user: vi.fn(), rate: vi.fn(), put: vi.fn(),
}));
vi.mock("@/lib/services/linode/client", () => ({
  LinodeClient: { request: mocks.read, get: (path: string) => mocks.read("GET",path), put:mocks.put },
}));
vi.mock("@/lib/supabase/server", () => ({
  createClient: () => ({ auth: { getUser: mocks.user } }),
  createWorkerClient: () => ({ from: mocks.from, rpc: mocks.rpc }),
}));
vi.mock("@/lib/cooldown/userbased", () => ({ limitByUser: mocks.rate }));
vi.mock("@/lib/services/compute/mutation-lock", () => ({ acquireVmMutation:mocks.lease, VmLockError:class extends Error {} }));
vi.mock("@/lib/audit", () => ({ AuditLogService: { create: mocks.audit } }));

const owner = "9fa3ef3c-3cc3-458d-8280-c3ab79e96046";
const key = "e3322438-3a2c-4fe2-9764-b321a0d2f802";
const ip = "192.0.2.100", region="us-east", prefix="2001:db8:5::";
const confirm = { name:"alpha", acknowledged:true as const };
const select = { ...confirm, key, revision:"r1" };
const db = { from:mocks.from, rpc:mocks.rpc } as unknown as SupabaseClient;
const leases = new Map([1,2].map(id => [id,{token:"lease-"+id, release:mocks.unlock}] as const));
const labels = ["panel","owner:"+owner,"reservation:"+key];
const reserved = {address:ip, type:"ipv4", reserved:true, public:true, region, linode_id:null, tags:labels };
const entry = (kind:Item["kind"],extra:Partial<Item>={}):Item=>({
  id:key,owner_id:owner,region,server_id:1,instance_id:11,kind,meta:{},state:"active",provider_ref:ip,updated_at:"r1",...extra,
});
function fixture(id=1):Context {
  const primary="192.0.2."+id, instance=id+10;
  return { db, items:[], path:"/linode/instances/"+instance,
    grants:{ public_ipv4:{},reserved_ipv4:{},ipv4_share:{failover_ready:true},ipv6_range:{prefix:64} },
    server:{id,owner,name:id===1?"alpha":"beta",instance,ip:primary,region,status:"stopped"},
    vm:{id:instance,region,tags:labels.slice(0,2),interface_generation:"legacy_config",status:"offline",ipv4:[primary,ip]} };
}
const page = (data: unknown[] = []) => ({ page:1, pages:1, results:data.length, data });
function chain(data: unknown, count=Array.isArray(data)?data.length:1) {
  const reply = {data,count};
  return {
    select(){return this},eq(){return this},neq(){return this},in(){return this},is(){return this},
    order(){return this},limit(){return this},maybeSingle(){return reply},
    then(resolve:(x:unknown)=>void){resolve(reply)},
  };
}
function ips(id=11,secondary=true,shared:unknown[]=[],isReserved=false) {
  const row = {region,public:true,type:"ipv4",linode_id:id};
  return {
    ipv4:{public:[{...row,address:"192.0.2."+(id-10)},...(secondary?[{...row,address:ip,reserved:isReserved}]:[])],private:[],shared,vpc:[],reserved:[]},
    ipv6:{slaac:{address:"2001:db8::"+id,linode_id:id},global:[]},
  };
}
const req=(body:unknown)=>new Request("https://app.example/api/services/networking/addresses/1",{
  method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body),
});
beforeEach(()=>{
  vi.resetAllMocks();
  mocks.from.mockImplementation(()=>chain([]));
  mocks.rpc.mockResolvedValue({data:true});
  mocks.lease.mockImplementation((id:number)=>leases.get(id));
  mocks.audit.mockResolvedValue(undefined);
});

describe("tenant address inventory",()=>{
  it("requires a session and enforces the shared limit before looking up any VM",async()=>{
    mocks.user.mockResolvedValueOnce({data:{user:null}}).mockResolvedValueOnce({data:{user:{id:owner}}});
    mocks.rate.mockReturnValueOnce({allowed:false});
    expect((await GET(new Request("https://example.org"))).status).toBe(401);
    expect((await GET(new Request("https://example.org"))).status).toBe(429);
    expect(mocks.from).not.toHaveBeenCalled();
  });
  it("drops stale bindings and arbitrary metadata, and keeps unknown IPs out of the response",async()=>{
    mocks.from.mockReturnValueOnce(chain([{id:1,linode_id:11,location:region,name:"alpha",ip:"192.0.2.1",status:"stopped"}]))
      .mockReturnValueOnce(chain([entry("public_ipv4",{meta:{private:"hidden"}}),entry("private_ipv4",{instance_id:88,provider_ref:"192.0.2.89"})]))
      .mockReturnValueOnce(chain([]));
    const result=await addressIndex(db,owner);
    expect(result.machines[0].resources.map(r=>r.address)).toEqual([ip]);
    expect(JSON.stringify(result)).not.toMatch(/hidden|192\.0\.2\.89|instance_id|provider_ref|owner_id/);
    expect(safeAddress("2001:db8::%private")).toBeNull();
    expect(safeAddress("192.0.2.3/24")).toBeNull();
    expect(safeAddress(prefix+"/64")).toBe(prefix+"/64");
    expect(mocks.read).not.toHaveBeenCalled();
  });
  it("rejects malformed provider IDs, IPs, and missing confirmations",async()=>{
    for(const body of [{action:"reserve",...confirm,linode_id:3},{action:"reserve",name:"alpha"},
      {action:"route_ipv6",...confirm,prefix:48},{action:"reverse_dns",...confirm,address:"name",hostname:null}])
      expect(addressCommand.safeParse(body).success).toBe(false);
  });
  it("verifies both owners before taking either lease",async()=>{
    mocks.from.mockReturnValueOnce(chain({id:1,provider:"linode",location:region,linode_id:11,name:"alpha"})).mockReturnValueOnce(chain(null));
    const response=await addresses(req({action:"share",...select,peer:2,peerName:"beta"}),owner,1);
    expect(response.status).toBe(404);
    expect(mocks.lease).not.toHaveBeenCalled();
    expect(mocks.read).not.toHaveBeenCalled();
  });
  it("stops when VM identity changes under the lease",async()=>{
    const row={id:1,name:"alpha",provider:"linode",linode_id:11,location:region};
    mocks.from.mockReturnValueOnce(chain(row)).mockReturnValueOnce(chain({...row,linode_id:12}));
    expect((await addresses(req({action:"reserve",...confirm}),owner,1)).status).toBe(409);
    expect(mocks.unlock).toHaveBeenCalledOnce();
    expect(mocks.read).not.toHaveBeenCalled();
  });
});

describe("scoped IP operations",()=>{
  it("requires funding, tags the reserved IP and independently verifies provider ownership",async()=>{
    const ctx=fixture();ctx.grants={};
    await expect(addressPlan(ctx,key,{action:"reserve",...confirm})).rejects.toThrow(/included/);
    const plan=await addressPlan(fixture(),key,{action:"reserve",...confirm});
    expect(plan.body).toEqual({region,tags:labels});
    mocks.read.mockResolvedValueOnce(reserved);
    expect(await plan.verify(reserved)).toEqual({reference:ip});
    await expect(plan.verify({...reserved,tags:["panel"]})).rejects.toThrow(/reservation/);
    await expect(plan.verify({...reserved,assigned_entity:{type:"linode",id:87}})).rejects.toThrow();
  });
  it("assigns only the registered unbound IP and verifies the secondary address",async()=>{
    const ctx=fixture();
    ctx.items=[entry("reserved_ipv4",{meta:{attached:false}})];
    mocks.read.mockResolvedValueOnce(ips(11,false)).mockResolvedValueOnce(reserved)
      .mockResolvedValueOnce({...reserved,linode_id:11,assigned_entity:{id:11,type:"linode"}}).mockResolvedValueOnce(ips(11,true,[],true));
    const plan=await addressPlan(ctx,key,{action:"assign",...select});
    expect(plan.body).toMatchObject({assignments:[{linode_id:11,address:ip}]});
    expect(await plan.verify({})).toEqual({reference:ip});
  });
  it("unreserves an unassigned address only on confirmed removal",async()=>{
    const ctx=fixture();ctx.items=[entry("reserved_ipv4",{meta:{attached:false}})];
    mocks.read.mockResolvedValueOnce(reserved).mockResolvedValueOnce(reserved).mockRejectedValueOnce({status:404});
    const plan=await addressPlan(ctx,key,{action:"unreserve",...select});
    expect(plan.remove).toBe(true);
    await expect(plan.verify({})).rejects.toThrow(/not confirmed/);
    await expect(plan.verify({})).resolves.toEqual({reference:ip});
  });
  it("requires a free funded public slot before converting a bound reservation",async()=>{
    const ctx=fixture();ctx.items=[entry("reserved_ipv4",{meta:{attached:true}})];
    delete ctx.grants.public_ipv4;
    mocks.read.mockResolvedValue({...reserved,linode_id:11,assigned_entity:{type:"linode",id:11}});
    await expect(addressPlan(ctx,key,{action:"unreserve",...select})).rejects.toThrow(/included/);
  });
  it("allows only the approved IPv6 prefix with a matching independent route",async()=>{
    const ctx=fixture();
    await expect(addressPlan(ctx,key,{action:"route_ipv6",prefix:56,...confirm})).rejects.toThrow();
    const network = ips();
    mocks.read.mockResolvedValueOnce(network);
    const plan=await addressPlan(ctx,key,{action:"route_ipv6",prefix:64,...confirm});
    expect(plan.body).toEqual({linode_id:11,prefix_length:64});
    const range={range:prefix,route_target:"2001:db8::11",prefix:64};
    const live={ipv6:{...network.ipv6,global:[range]}};
    mocks.read.mockResolvedValueOnce({...range,is_bgp:false,linodes:[11],region}).mockResolvedValueOnce(live);
    expect(await plan.verify({...range,range:prefix+"/64"})).toEqual({reference:prefix+"/64"});
    mocks.read.mockResolvedValueOnce({...range,is_bgp:true,linodes:[11,12],region}).mockResolvedValueOnce(live);
    await expect(plan.verify(range)).rejects.toThrow(/exclusive/);
  });
  it("refuses to overwrite a shared address and confirms safe withdrawal",async()=>{
    const own=fixture(), peer=fixture(2);
    own.items=[entry("public_ipv4")];
    const cmd={...select,action:"share" as const,peer:2,peerName:"beta"};
    mocks.read.mockResolvedValueOnce(ips()).mockResolvedValueOnce(page()).mockResolvedValueOnce(ips(12,false,[{address:"192.0.2.44"}]));
    await expect(sharePlan(peer,own,cmd)).rejects.toThrow(/already/);
    mocks.read.mockResolvedValueOnce(ips()).mockResolvedValueOnce(page()).mockResolvedValueOnce(ips(12,false));
    const share=await sharePlan(peer,own,cmd);
    expect(share.body).toEqual({ips:[ip],linode_id:12});
    mocks.read.mockResolvedValue(ips(12,false,[{address:ip}]));
    expect(await share.verify({})).toEqual({reference:ip});
    peer.items=[entry("ipv4_share",{server_id:2,instance_id:12})];
    const remove=await unsharePlan(peer,{...select,action:"unshare"});
    expect(remove.body).toEqual({ips:[],linode_id:12});
    mocks.read.mockResolvedValue(ips(12,false));
    await expect(remove.verify({})).resolves.toEqual({reference:ip});
  });
  it("keeps the source locked while an IP share depends on it",async()=>{
    const ctx=fixture();ctx.items=[entry("public_ipv4")];
    mocks.read.mockResolvedValueOnce(ips()).mockResolvedValueOnce(page());
    mocks.from.mockReturnValueOnce(chain([{id:"peer-share"}]));
    await expect(addressPlan(ctx,key,{action:"release",...select,kind:"public_ipv4"})).rejects.toThrow(/sharing/);
  });
  it.each([[400,"declined"],[503,"review"]] as const)("sends one move on provider failure %s",async(status,outcome)=>{
    const src=fixture(),dst=fixture(2);
    src.items=[entry("public_ipv4")];
    mocks.read.mockImplementation(async(method:string,path:string)=>{
      if(method==="POST") throw {status};
      if(path.endsWith("/nodebalancers?page_size=500"))return page();
      return path.includes("/11/") ? ips() : ips(12,false);
    });
    await expect(moveAddress(src,dst,{...select,action:"move",kind:"public_ipv4",peer:2,peerName:"beta"},leases))
      .rejects.toMatchObject({uncertain:outcome==="review"});
    expect(mocks.rpc.mock.calls[0][0]).toBe("begin_vm_address_move");
    expect(mocks.rpc.mock.calls[1][1].p_result).toBe(outcome);
    expect(mocks.read.mock.calls.filter(([method])=>method==="POST")).toHaveLength(1);
  });
  it("moves a verified secondary address between two owned stopped VMs",async()=>{
    const src=fixture(),dst=fixture(2);
    src.items=[entry("public_ipv4")];
    let moved=false;
    mocks.read.mockImplementation(async(method:string,path:string)=>{
      if(method==="POST") {moved=true;return {};}
      if(path.endsWith("/nodebalancers?page_size=500"))return page();
      if(path.endsWith("/ips"))return path.includes("/11/") ? ips(11,!moved) : ips(12,moved);
      return path.endsWith("/11")?src.vm:dst.vm;
    });
    const command={...select,action:"move" as const,kind:"public_ipv4" as const,peer:2,peerName:"beta"};
    await expect(moveAddress(src,{...dst,server:{...dst.server,owner:"another"}},command,leases)).rejects.toThrow();
    expect(mocks.rpc).not.toHaveBeenCalled();
    await moveAddress(src,dst,command,leases);
    expect(mocks.rpc.mock.calls[1][1].p_result).toBe("confirmed");
  });
});
