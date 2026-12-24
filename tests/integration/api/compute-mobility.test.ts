import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/services/compute/vms/[id]/mobility/route";
import { GET as apiRead, POST as apiSubmit } from "@/app/api/v1/compute/instances/[instanceId]/mobility/route";

const m = vi.hoisted(() => ({
  read: vi.fn(), submit: vi.fn(), session: vi.fn(), apiAuth: vi.fn(), after: vi.fn(), rate: vi.fn(),
}));
vi.mock("next/server", async original => ({
  ...await original<typeof import("next/server")>(), after: m.after,
}));
vi.mock("@/lib/services/compute/providers/linode/mobility", () => ({
  previewMobility: m.read, submitMobility: m.submit, reconcileMobility: vi.fn(),
}));
vi.mock("@/lib/api-auth", () => ({ authenticateApiRequest: m.apiAuth, getRateLimitConfig: () => ({limit:10,windowMs:60000}) }));
vi.mock("@/lib/cooldown/userbased", () => ({ limitByUser: m.rate }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: () => ({ auth: { getUser: m.session } }), createWorkerClient: () => ({ mockedDB:true }),
}));
const ctx = { params:Promise.resolve({id:"42"}) };
const api = { params:Promise.resolve({instanceId:"42"}) };
const request = (body?:object) => new NextRequest("https://example.org/mobility",
  body ? { method:"POST",body:JSON.stringify(body) } : {});
const order = {action:"clone",label:"copy-new",expected_hourly_usd:0.02,acknowledge:true,confirm_name:"web",
  request_id:"550e8400-e29b-41d4-a716-446655440000"};
beforeEach(()=>{
  vi.clearAllMocks();
  m.session.mockResolvedValue({data:{user:{id:"owner"}}});
  m.apiAuth.mockResolvedValue({authenticated:true,userId:"owner"});
  m.rate.mockResolvedValue({allowed:true});
  m.read.mockResolvedValue({eligible:false,operations:[]});
  m.submit.mockResolvedValue({id:"task",state:"observing"});
});
describe("dashboard and v1 mobility",()=>{
  it("uses the authenticated owner on GET and avoids caching",async()=>{
    for(const response of [await GET(request(),ctx),await apiRead(request(),api)]) {
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(await response.json()).toEqual({data:{eligible:false,operations:[]}});
    }
    expect(m.read).toHaveBeenCalledTimes(2);
    expect(m.read).toHaveBeenCalledWith({mockedDB:true},42,"owner");
  });
  it("doesn't process signed-out or throttled requests",async()=>{
    m.session.mockResolvedValueOnce({data:{user:null}});
    m.apiAuth.mockResolvedValueOnce({authenticated:false,status:401});
    expect((await POST(request(order),ctx)).status).toBe(401);
    expect((await apiSubmit(request(order),api)).status).toBe(401);
    m.rate.mockResolvedValue({allowed:false,retryAfterSec:60});
    expect((await apiSubmit(request(order),api)).status).toBe(429);
    expect((await POST(request(order),ctx)).status).toBe(429);
    expect(m.submit).not.toHaveBeenCalled();
  });
  it("rejects injected destination and user identifiers before reaching provider code",async()=>{
    expect((await POST(request({...order,linode_id:42}),ctx)).status).toBe(400);
    expect((await apiSubmit(request({...order,owner:"another"}),api)).status).toBe(400);
    expect(m.submit).not.toHaveBeenCalled();
  });
  it("returns accepted rather than completed for recorded requests and arranges a follow-up",async()=>{
    for(const response of [await POST(request(order),ctx),await apiSubmit(request(order),api)]) {
      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({data:{state:"observing"}});
    }
    expect(m.submit).toHaveBeenCalledWith({mockedDB:true},42,"owner",order);
    expect(m.after).toHaveBeenCalledTimes(2);
  });
});
