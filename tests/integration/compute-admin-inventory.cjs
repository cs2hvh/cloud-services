// Node-only operator inventory contract. All reads, leases and mutations use fixtures.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const root = "apps/admin/app/api/admin/servers";
function load(file, modules) {
  const output = ts.transpileModule(fs.readFileSync(path.join(__dirname, "../..", file), "utf8"), {
    fileName: file, reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  assert.deepEqual(output.diagnostics, []);
  const exports = {};
  new Function("exports", "require", output.outputText)(exports, name => modules[name] || {});
  return exports;
}

async function main() {
  const owner = "af19b0fa-63b7-49a2-a2ef-fcd13f92cc13";
  const vm = { id: 9, owner_id: owner, name: "web", provider: "linode", location: "us-ord", status: "running",
    plan_slug: "linode:g8-dedicated-4-2", billing_service_id: "meter-private" };
  const tables = {
    servers: [vm], proxmox_hosts: [], linode_regions: [{ id: "us-ord", label: "Chicago" }],
    service_meters: [{ service_id: "meter-private", user_id: owner }],
    compute_vm_leases: [{ server_id: 9, kind: "resize", expires_at: "2030-01-01T00:00:00Z" }],
  };
  let admin = false, failed = "", calls = [], mutations = 0, leases = 0;
  const db = {
    schema: () => db,
    from(table) {
      const query = {
        maybeSingle: async () => ({ data: vm }),
        then(fn) { return fn(table === failed ? { error: { message: "fixture failure" } } :
          { data: tables[table], count: tables[table].length }); },
      };
      for (const op of ["select","eq","is","in","gt","order","range","or"]) {
        query[op] = (...args) => { calls.push([table, op, ...args]); return query; };
      }
      return query;
    },
  };
  const modules = {
    "next/server": { NextResponse: Response },
    "@/lib/supabase/auth": { requireAdmin: async () => ({ ok: admin }) },
    "@/lib/supabase/server": { createServiceClient: async () => db },
    "@admin/lib/compute-mutations": {
      withAdminVmLease: async (_, id, kind, run) => { assert.equal(id, 9); leases++; return run(() => {}); },
      submitPower: async () => { mutations++; return { ok: true, pending: true }; },
    },
    "@/lib/services/compute/server-lifecycle": { destroyServer: async () => { mutations++; return { success: true }; } },
    "@/lib/audit": { AuditLogService: { create: async () => {} } },
  };
  const inventory = load(root + "/inventory.ts", modules);
  modules["./inventory"] = modules["../inventory"] = inventory;
  const list = load(root + "/route.ts", modules).GET;
  const detail = load(root + "/[id]/route.ts", modules);
  const power = load(root + "/[id]/power/route.ts", modules).POST;
  const ctx = { params: Promise.resolve({ id: "9" }) };
  const request = q => new Request("https://example.org/api/admin/servers?" + q);
  for (const action of [list, detail.GET, power, detail.DELETE]) assert.equal((await action(request(""), ctx)).status, 403);
  assert.equal(calls.length, 0);
  admin = true;
  assert.equal((await list(request("owner=not-a-uuid"))).status, 400);
  assert.equal(calls.length, 0);
  const result = await list(request("owner=" + owner + "&search=g8-dedicated&status=running&provider=linode&region=us-ord"));
  assert.match(result.headers.get("cache-control"), /no-store/);
  assert.equal(result.status, 200);
  const payload = await result.json();
  for (const [column, value] of Object.entries({ owner_id: owner, status: "running", provider: "linode", location: "us-ord" })) {
    assert.ok(calls.some(c => c[0] === "servers" && c[1] === "eq" && c[2] === column && c[3] === value));
  }
  assert.ok(calls.some(c => c[1] === "or" && c[2].includes("plan_slug.ilike.%g8-dedicated%")));
  assert.equal(payload.data[0].region_label, "Chicago");
  assert.equal(payload.data[0].meter, "active");
  assert.equal(payload.data[0].lease.kind, "resize");
  assert.doesNotMatch(JSON.stringify(payload), /meter-private/);
  tables.service_meters[0].user_id = "someone-else";
  const details = async () => (await (await detail.GET(request(""), ctx)).json()).data;
  assert.equal((await details()).meter, "owner mismatch");
  tables.service_meters = [];
  assert.equal((await details()).meter, "missing");
  failed = "service_meters";
  assert.equal((await details()).meter, "unknown");
  failed = "compute_vm_leases";
  assert.equal((await details()).lease, "unknown");
  assert.equal(calls.some(c => c[1] === "select" && c[2] === "*"), false);
  const cmd = { headers: new Headers({ "x-vm-target": "stale" }), json: async () => ({ action: "stop" }) };
  assert.equal((await power(cmd, ctx)).status, 409);
  assert.equal((await detail.DELETE(cmd, ctx)).status, 409);
  assert.equal(leases, 2);
  assert.equal(mutations, 0);
  cmd.headers.set("x-vm-target", encodeURIComponent(JSON.stringify([9, vm.name, owner, vm.status])));
  assert.equal((await power(cmd, ctx)).status, 202);
  assert.equal((await detail.DELETE(cmd, ctx)).status, 200);
  assert.equal(mutations, 2);
  console.log("PASS admin server inventory, owner links, scoped meter/lease diagnostics, stale power and delete checks");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
