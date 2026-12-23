import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { GET, PATCH } from "@admin/app/api/admin/users/route";
import { GET as detail } from "@admin/app/api/admin/users/[id]/route";
import { GET as overview } from "@admin/app/api/admin/users/overview/route";
import { countsForPage, emailOwner, resourceCount } from "@admin/app/api/admin/users/directory";
import { ownedVms, vmSummary, fleetFor, machineLink } from "@admin/app/api/admin/users/owned-vms";

const m = vi.hoisted(() => ({
  admin: vi.fn(), customer: vi.fn(), audit: vi.fn(), db: vi.fn(),
  auth: vi.fn(), directory: vi.fn(),
}));
vi.mock("@/lib/supabase/auth", () => ({ requireAdmin: m.admin }));
vi.mock("@/lib/supabase/server", () => ({ createServiceClient: m.db }));
vi.mock("@admin/lib/customer-data", () => ({ requireCustomerDataAccess: m.customer, auditCustomerRead: m.audit }));

const owner = "3de270ca-2b28-45a9-ba06-b4ea513eda45";
const actor = "73d270ca-2b28-45a9-ba06-b4ea513eda45";
const req = (search = "") => new Request("https://example.org/api/admin/users" + search);
const profile = { id: owner, roles: ["member"], username: "alice", suspend: false };
const vm = { id: 17, name: "blue", os: "Debian", created_at: "2026-01-01", status: "stopped",
  cpu_cores: 2, memory_mb: 2048, hourly_cost: "0.01005", location: "us-east", provider: "linode" };
const profiles = {
  select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), contains: vi.fn().mockReturnThis(),
  order: vi.fn().mockReturnThis(), or: vi.fn().mockReturnThis(), range: vi.fn(), maybeSingle: vi.fn(),
  update: vi.fn().mockReturnThis(), single: vi.fn(),
};
const machines = {
  select: vi.fn().mockReturnThis(), in: vi.fn().mockReturnThis(), order: vi.fn().mockReturnThis(),
  eq: vi.fn().mockReturnThis(), limit: vi.fn(), range: vi.fn(),
};
const regional = { select: vi.fn().mockReturnThis(), in: vi.fn() };
const db = { auth: { admin: { getUserById: m.auth, listUsers: m.directory } },
  from: (table: string) => table === "servers" ? machines : table === "user_profiles" ? profiles
    : table === "linode_regions" ? regional : {
      select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(), in: vi.fn().mockReturnThis(),
      range: async () => ({ count: 0, data: [] }), limit: async () => ({ count: 0, data: [] }),
    },
} as unknown as SupabaseClient;

beforeEach(() => {
  vi.clearAllMocks();
  m.admin.mockResolvedValue({ ok: true, userId: actor });
  m.customer.mockResolvedValue({ ok: true, userId: actor, email: "support@example.org" });
  m.db.mockResolvedValue(db);
  m.auth.mockResolvedValue({ data: { user: { email: "alice@example.org" } } });
  profiles.range.mockResolvedValue({ data: [profile], count: 1 });
  profiles.maybeSingle.mockResolvedValue({ data: profile });
  machines.range.mockResolvedValue({ data: [{ owner_id: owner }], count: 1 });
  machines.limit.mockResolvedValue({ data: [vm], count: 1 });
  regional.in.mockResolvedValue({ data: [{ id: "us-east", label: "East" }] });
});

describe("Admin user directory", () => {
  it("rejects unauthorized list, overview and customer reads before data access", async () => {
    m.admin.mockResolvedValue({ ok: false });
    m.customer.mockResolvedValue({ ok: false });
    expect((await GET(req())).status).toBe(403);
    expect((await overview()).status).toBe(403);
    expect((await detail(req(), { params: Promise.resolve({ id: owner }) })).status).toBe(403);
    expect(m.db).not.toHaveBeenCalled();
  });

  it("combines exact ID, role, access, 2FA and order before pagination", async () => {
    const res = await GET(req(`?search=${owner}&suspended=false&role=member&two_factor=true&sort=name&page=2&limit=15`));
    expect(res.status).toBe(200);
    expect(profiles.eq.mock.calls).toEqual([["id", owner], ["suspend", false], ["two_factor_enabled", true]]);
    expect(profiles.contains).toHaveBeenCalledWith("roles", ["member"]);
    expect(profiles.order).toHaveBeenCalledWith("display_name", { ascending: true });
    expect(profiles.range).toHaveBeenCalledWith(15, 29);
    expect((await res.json()).data[0].stats).toEqual({servers:1, gameServers:0, clusters:0});
    expect(m.directory).not.toHaveBeenCalled();
  });

  it("matches exact emails case-insensitively beyond the first auth page", async () => {
    m.directory.mockResolvedValueOnce({ data: { users: [{id: actor,email:"other@example.org"}], nextPage:2 } })
      .mockResolvedValueOnce({ data: { users: [{id: owner,email:"Alice+team@example.org"}] } });
    expect(await emailOwner(db,"alice+team@example.org")).toBe(owner);
    expect(m.directory).toHaveBeenCalledTimes(2);
    m.directory.mockResolvedValueOnce({ data: { users: [] } });
    const res = await GET(req("?search=absent%40example.org"));
    expect((await res.json()).data).toEqual([]);
    expect(profiles.range).not.toHaveBeenCalled();
  });

  it("handles capped resource pages and keeps unavailable separate from zero", async () => {
    machines.range.mockResolvedValueOnce({count:2,data:[{owner_id:owner}]})
      .mockResolvedValueOnce({count:2,data:[{owner_id:owner}]});
    const counts = await countsForPage(db,"servers",[owner,actor]);
    expect(resourceCount(counts,owner)).toBe(2);
    expect(resourceCount(counts,actor)).toBe(0);
    machines.range.mockResolvedValueOnce({error:{message:"unavailable"}});
    expect(resourceCount(await countsForPage(db,"servers",[owner]),owner)).toBeNull();
  });

  it("retains self-demotion and self-suspension guards", async () => {
    for (const change of [{suspend:true},{roles:["member"]}]) {
      const response = await PATCH(new Request("https://example.org",{
        method:"PATCH", body: JSON.stringify({ userId:actor.toUpperCase(), ...change }),
      }));
      expect(response.status).toBe(400);
    }
    expect(profiles.update).not.toHaveBeenCalled();
  });

  it("links by owner or local ID, preserving rates and withholding provider metadata", async () => {
    const fleet = await ownedVms(db, owner);
    expect(machines.eq).toHaveBeenCalledWith("owner_id", owner);
    expect(fleet?.machines[0]).toMatchObject({name:"blue",status:"stopped",region:"East",hourly_cost:0.01005});
    expect(fleet?.machines[0]).not.toHaveProperty("provider");
    expect(vmSummary(fleet)).toEqual({count:1,hourly:0.01005});
    expect(fleetFor(owner)).toBe("/servers?owner="+owner);
    expect(machineLink(17)).toBe("/servers?vm=17");
    expect(vmSummary({machines:[],count:3})?.hourly).toBeNull();
    machines.limit.mockResolvedValueOnce({error:{message:"unavailable"}});
    expect(await ownedVms(db,owner)).toBeNull();
  });

  it("audits detail reads, returning null on unavailable inventory", async () => {
    machines.limit.mockResolvedValueOnce({error:{message:"unavailable"}});
    const result = await detail(req(), { params: Promise.resolve({id:owner}) });
    expect(result.status).toBe(200);
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({subjectId:owner}));
    expect((await result.json()).stats.totalServers).toBeNull();
    expect(result.headers.get("cache-control")).toContain("no-store");
  });

  it("counts globally with paginated signup data and no artificial account limit", async () => {
    const joined = new Date().toISOString();
    const pages = vi.fn()
      .mockResolvedValueOnce({ count: 2, data: [{ created_at: joined }] })
      .mockResolvedValueOnce({ count: 2, data: [{ created_at: joined }] });
    const totals = [75001, 3, 4, 12, 2];
    m.db.mockResolvedValueOnce({
      from: () => ({
        select: (_columns: string, opts: { head?: boolean }) => {
          const result = { count: totals.shift() };
          if (opts.head) return { ...result, contains: () => result, eq: () => result, gte: () => result };
          return { gte: vi.fn().mockReturnThis(), order: vi.fn().mockReturnThis(), range: pages };
        },
      }),
    });
    const result = await overview();
    expect(result.status).toBe(200);
    const data = await result.json();
    expect(data.totals).toEqual({ users: 75001, admins: 3, suspended: 4, twoFactor: 12, new30d: 2 });
    expect(data.signupSeries.at(-1).count).toBe(2);
    expect(pages).toHaveBeenCalledTimes(2);
  });

  it("never converts an unavailable profile store to an empty successful search", async () => {
    profiles.range.mockResolvedValueOnce({error:{message:"unavailable"}});
    expect((await GET(req("?search=Alice"))).status).toBe(503);
  });
});
