import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET as list, POST as create } from "@/app/api/v1/networking/load-balancers/route";
import { GET as metrics, POST as configure } from "@/app/api/v1/networking/load-balancers/[id]/route";
import { POST as firewall } from "@/app/api/v1/networking/firewalls/[id]/route";
import { GET as firewallList } from "@/app/api/v1/networking/firewalls/route";
import { POST as privateChange } from "@/app/api/v1/networking/networks/[id]/route";
import { GET as privateList } from "@/app/api/v1/networking/networks/route";
import { POST as addressChange } from "@/app/api/v1/networking/addresses/[id]/route";
import { GET as ipList } from "@/app/api/v1/networking/addresses/route";

const m=vi.hoisted(()=>({auth:vi.fn(),limit:vi.fn(),load:vi.fn(),firewall:vi.fn(),inventory:vi.fn(),
  addresses:vi.fn(),networks:vi.fn(),index:vi.fn()}));
vi.mock("@/lib/api-auth",()=>({authenticateApiRequest:m.auth,getRateLimitConfig:()=>({limit:15,windowMs:60000})}));
vi.mock("@/lib/cooldown/userbased",()=>({limitByUser:m.limit}));
vi.mock("@/lib/services/networking/networks/service",()=>({networkMachine:m.networks,networkIndex:m.index}));
vi.mock("@/lib/services/networking/firewalls/service",()=>({manageFirewall:m.firewall,firewallInventory:m.inventory}));
vi.mock("@/lib/services/networking/addresses/service",()=>({addresses:m.addresses}));
vi.mock("@/lib/services/networking/load-balancers/handler",()=>({handleForOwner:m.load}));
const id="338ecf5e-d101-4851-beaa-b9efb13c121a";
function call(method:string,path:string){
  return new NextRequest("https://example.invalid/api/v1/networking/"+path,{method});
}
const context=(id="7")=>({params:Promise.resolve({id})});
const userId="customer";
beforeEach(()=>{
  vi.resetAllMocks();
  m.auth.mockResolvedValue({authenticated:true,userId});
  m.limit.mockResolvedValue({allowed:true,remaining:14});
  for(const service of [m.load,m.firewall,m.inventory,m.index,m.networks,m.addresses]){
    service.mockImplementation(async()=>Response.json({data:{confirmed:true},debug:"internal"}));
  }
});
describe("networking credential API",()=>{
  it("protects all inventories with API auth and per-account limits",async()=>{
    m.auth.mockResolvedValue({authenticated:false,status:401});
    for(const read of [ipList,privateList,firewallList,list]) {
      expect((await read(call("GET",""),context())).status).toBe(401);
    }
    expect(m.limit).not.toHaveBeenCalled();
    m.auth.mockResolvedValue({authenticated:true,userId});
    m.limit.mockResolvedValue({allowed:false,remaining:0,retryAfterSec:4});
    const response=await configure(call("POST","load-balancers/"+id),context(id));
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("4");
    expect(m.load).not.toHaveBeenCalled();
  });
  it("passes only authenticated identity and local numeric IDs to VM services",async()=>{
    for(const [handler,service] of [[firewall,m.firewall],[privateChange,m.networks],[addressChange,m.addresses]] as const) {
      const request=call("POST","any/7");
      expect((await handler(request,context("7x"))).status).toBe(400);
      expect(service).not.toHaveBeenCalled();
      const result=await handler(request,context());
      const args=service===m.addresses?[request,userId,7]:[request,7,userId];
      expect(service).toHaveBeenCalledWith(...args);
      expect(result.headers.get("Cache-Control")).toContain("no-store");
      expect(await result.json()).toEqual({data:{confirmed:true}});
    }
  });
  it("preserves create and pending status and routes metrics to the scoped balancer",async()=>{
    m.load.mockResolvedValueOnce(Response.json({data:{id}}, {status:201}));
    expect((await create(call("POST","load-balancers"),context())).status).toBe(201);
    const req=call("GET","load-balancers/"+id+"?view=metrics");
    await metrics(req,context(id));
    expect(m.load).toHaveBeenLastCalledWith(req,userId,id);
    m.firewall.mockResolvedValueOnce(Response.json({data:{pending:true}}, {status:202}));
    expect((await firewall(call("POST","firewalls/7"),context())).status).toBe(202);
  });
  it("normalizes rejection envelopes and never exposes debug fields",async()=>{
    m.networks.mockResolvedValueOnce(Response.json({message:"Refresh this VM",raw:"hidden"},{status:409}));
    const result=await privateChange(call("POST","networks/7"),context());
    expect(result.status).toBe(409);
    expect(await result.json()).toEqual({error:"CONFLICT",message:"Refresh this VM"});
  });
});
