import type { SupabaseClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  mobilityRequest, eligibleTargets, type ManagedVM, type MobilityRequest,
} from "@/lib/services/compute/providers/linode/mobility-eligibility";
import { reconcileMobility, submitMobility } from "@/lib/services/compute/providers/linode/mobility";

const m = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), all: vi.fn(), catalog: vi.fn(), lease: vi.fn(), release: vi.fn(),
  audit: vi.fn(), rpc: vi.fn(), read: vi.fn(), replay: vi.fn(), scheduled: vi.fn(),
}));
vi.mock("@/lib/services/linode/client", () => ({ LinodeClient: { get: m.get, post: m.post, getAllPages: m.all } }));
vi.mock("@/lib/admin/platform-settings", () => ({ getLinodeDeployEnabled: async () => true }));
vi.mock("@/lib/services/compute/mutation-lock", () => ({ acquireVmMutation: m.lease }));
vi.mock("@/lib/audit", () => ({ AuditLogService: { create: m.audit } }));
vi.mock("@/lib/pricing/linode-catalog", async original => ({
  ...await original<typeof import("@/lib/pricing/linode-catalog")>(), getLinodeCatalog: m.catalog,
}));

const source = {
  id: 41, status: "stopped", provider: "linode", name: "web", owner_id: "user",
  linode_id: 187, location: "east", plan_slug: "linode:basic", ip: "192.0.2.10",
  hourly_cost: 0.015, billing_service_id: "meter",
} satisfies ManagedVM & { provider: string };
const db = {
  from(table: string) {
    return {
      select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), in: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(), limit: m.scheduled,
      maybeSingle: table === "servers" ? m.read : m.replay,
    };
  }, rpc: m.rpc,
} as unknown as SupabaseClient;
const common = { request_id: "550e8400-e29b-41d4-a716-446655440000", confirm_name: "web", acknowledge: true } as const;
const clone = { ...common, action: "clone", label: "copy", expected_hourly_usd: 0.02 } as const;
const move = { ...common, action: "migrate", region: "west", expected_hourly_usd: 0.03 } as const;
const upgrade = { ...common, action: "upgrade", expected_hourly_usd: source.hourly_cost } as const;
const regions = ["east","west"].map(id => ({
  id, label: id, status: "ok", site_type: "core", capabilities: ["Linodes","Disk Encryption","Linode Interfaces"],
}));
const plan = {
  id: "basic", class: "standard", label: "Shared", vcpus: 2, memoryMB: 2048, diskGB: 25,
  listHourlyUSD: 0.02, markupPct: 1, floorPerHourUSD: 0, regionPrices: [{id:"west",hourly:0.03}],
  backupsHourlyUSD: null,
};
const vm = {
  id: 187, region: "east", type: "basic", site_type: "core", label: "primary",
  tags: ["owner:user","panel"], status: "offline", disk_encryption: "enabled",
  has_user_data: false, interface_generation: "legacy_config", ipv4: ["192.0.2.10"],
  ipv6: null, backups: {enabled:false}, specs: {disk:25600, memory:2048, vcpus:2},
};
const point = {
  id: "operation", action: "clone", state: "observing", owner_id: "user", server_id: 41, provider_id: 187,
  target_label: "vm-new", target_provider_id: 290, source_ip: source.ip,
  target: { region:"east", type:"basic", diskGB:25, memoryMB:2048, vcpus:2 },
  layout:["ext4:25600"], created_at: new Date().toISOString(),
};
const targetVM = { ...vm, id: 290, label: "vm-new", ipv4: ["192.0.2.29"], created: point.created_at };
const list = (data: object[]) => ({ data, pages: 1, results: data.length });
function fixture(machine: typeof vm) {
  return {
    "": machine,
    "/ips": { ipv4: { public:[{address:machine.ipv4[0],linode_id:machine.id}], private:[], shared:[] }, ipv6:{global:[]} },
    "/volumes": list([]), "/nodebalancers": list([]), "/firewalls": list([]),
    "/configs": list([{id:22,interfaces:[],devices:{sda:{disk_id:1}}}]),
    "/disks": list([{id:1,size:25600,filesystem:"ext4",disk_encryption:"enabled",status:"ready"}]),
  } as Record<string,unknown>;
}
let resources: Record<string,unknown>;
const submit = (request: MobilityRequest) => submitMobility(db, source.id, source.owner_id, request);
beforeEach(() => {
  vi.resetAllMocks();
  resources = fixture(vm);
  m.read.mockResolvedValue({ data: source });
  m.replay.mockResolvedValue({ data: null });
  m.scheduled.mockResolvedValue({ data:[point] });
  m.lease.mockResolvedValue({ token:"private-token", release:m.release });
  m.release.mockResolvedValue(undefined);
  m.audit.mockResolvedValue(undefined);
  m.catalog.mockResolvedValue({
    plans: [plan, {...plan,id:"newer"}], regions, regionsWithAvailabilityData:new Set(), availability:new Map(),
  });
  m.all.mockImplementation(async path => path === "/regions" ? regions :
    regions.flatMap(r => ["basic","newer"].map(type => ({plan:type,region:r.id,available:true}))));
  m.get.mockImplementation(async (path:string) => {
    if (path.startsWith("/linode/types/")) return {
      id: path.split("/").pop(), successor: "newer", disk: 25600, memory: 2048, vcpus: 2,
    };
    const key = path.replace(/^\/linode\/instances\/\d+/,"");
    if (key in resources) return resources[key];
    throw new Error("Unexpected request " + path);
  });
  m.rpc.mockImplementation(async (name:string, args) => name === "begin_vm_mobility"
    ? { data: {...point,...args.p, id: "operation", state:"submitting"} }
    : { data: {...point, state:args.p_state} });
  m.post.mockResolvedValue({});
});

describe("provider-assisted VM operations", () => {
  it("prices the clone and regional migration while preserving a free upgrade's frozen charge",async()=>{
    const { quotes } = await eligibleTargets(db,source);
    expect(quotes.clone?.hourlyUSD).toBe(0.02);
    expect(quotes.migrations.map(p=>[p.region,p.hourlyUSD])).toEqual([["west",0.03]]);
    expect(quotes.upgrade?.hourlyUSD).toBe(0.015);
  });
  it("never accepts another VM as a clone target, unexpected operations or missing acknowledgment",()=>{
    expect(mobilityRequest.safeParse({...clone,linode_id:9}).success).toBe(false);
    expect(mobilityRequest.safeParse({...upgrade,type:"free"}).success).toBe(false);
    expect(mobilityRequest.safeParse({...move,acknowledge:false}).success).toBe(false);
  });
  it("requires verified owner metadata and a stopped, encrypted source",async()=>{
    for (const patch of [{tags:["panel","owner:other"]},{status:"running"},{disk_encryption:"disabled"},
      {has_user_data:true},{backups:{enabled:true}},{site_type:"distributed"}]) {
      resources[""] = {...vm,...patch};
      await expect(submit(clone)).rejects.toThrow();
    }
    expect(m.rpc).not.toHaveBeenCalled();
    expect(m.post).not.toHaveBeenCalled();
  });
  it("rejects private interfaces, extra disks, external volumes, firewall and incomplete reads",async()=>{
    for (const change of [
      {"/configs":list([{id:22,linode_id:187,interfaces:[{purpose:"vpc"}],devices:{sda:{disk_id:1}}}])},
      {"/configs":list([{id:22,linode_id:999,interfaces:[],devices:{sda:{disk_id:1}}}])},
      {"/configs":list([{id:22,linode_id:187,interfaces:[],devices:{sda:{volume_id:2}}}])},
      {"/volumes": list([{id:55}])}, {"/firewalls":list([{id:1}])}, {"/nodebalancers":{data:[],pages:2,results:1}},
      {"/ips": {ipv4:{public:[{address:source.ip,linode_id:187}],private:[{}],shared:[]},ipv6:{global:[]}}},
      {"/disks": list([{id:2,size:25000,filesystem:"ext4",disk_encryption:"enabled",status:"ready"}])},
    ]) {
      resources = {...fixture(vm), ...change};
      await expect(submit(clone)).rejects.toThrow();
    }
    expect(m.post).not.toHaveBeenCalled();
    expect(m.rpc).not.toHaveBeenCalled();
  });
  it("requires live capacity and current price before taking the one-hour hold",async()=>{
    await expect(submit({...clone,expected_hourly_usd:0.01})).rejects.toThrow(/rate/);
    m.all.mockImplementation(async path => path==="/regions"?regions:[]);
    await expect(submit(clone)).rejects.toThrow(/capacity/);
    expect(m.rpc).not.toHaveBeenCalled();
    expect(m.post).not.toHaveBeenCalled();
  });
  it("creates the durable claim before the provider call and never boots or targets another VM",async()=>{
    const receipt=await submit(clone);
    expect(m.lease).toHaveBeenCalledWith(41,"clone",7200);
    expect(m.rpc.mock.invocationCallOrder[0]).toBeLessThan(m.post.mock.invocationCallOrder[0]);
    expect(m.post).toHaveBeenCalledExactlyOnceWith("/linode/instances/187/clone",{
      region:"east", type:"basic", configs:[22], private_ip:false,backups_enabled:false,label:expect.stringMatching(/^vm-[a-z0-9]+$/),
    });
    expect(JSON.stringify(receipt)).not.toMatch(/private-token|provider_id|owner_id/);
  });
  it("posts the correct migration or successor operation",async()=>{
    await submit(move);
    await submit(upgrade);
    expect(m.post.mock.calls).toEqual([
      ["/linode/instances/187/migrate",{region:"west",type:"cold",upgrade:false}],
      ["/linode/instances/187/mutate",{allow_auto_disk_resize:false}],
    ]);
  });
  it("checks an ambiguous submission without repeating the paid POST",async()=>{
    m.post.mockRejectedValueOnce({code:"TIMEOUT"});
    expect((await submit(clone)).state).toBe("observing");
    m.replay.mockResolvedValueOnce({data:{...point,requested_label:clone.label,target:{hourlyUSD:0.02}}});
    expect((await submit(clone)).id).toBe("operation");
    expect(m.post).toHaveBeenCalledTimes(1);
    expect(m.release).not.toHaveBeenCalled();
  });
  it("finalizes only an independently verified stopped target with matching disks and owner",async()=>{
    resources = fixture(targetVM);
    expect(await reconcileMobility(db)).toMatchObject({completed:1});
    for (const patch of [{status:"running"},{tags:["owner:other","panel"]},{region:"west"},{label:"source"}]) {
      resources[""] = {...targetVM,...patch};
      expect(await reconcileMobility(db)).toMatchObject({pending:1});
    }
    expect(m.post).not.toHaveBeenCalled();
  });
  it("keeps an unchanged source pending and escalates an expired operation without resubmitting",async()=>{
    m.scheduled.mockResolvedValue({data:[{...point,action:"migrate",target:{...point.target,region:"west"},
      created_at:"2026-01-01T00:00:00Z"}]});
    expect(await reconcileMobility(db)).toMatchObject({review:1});
    expect(m.post).not.toHaveBeenCalled();
  });
});
