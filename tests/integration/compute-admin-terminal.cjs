// Offline regression for operator teardown. Dependencies are mocked and
// TypeScript is compiled in memory. No app environment or database required.
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const ts = require("typescript");

function fixture({ rejectMarker = false, rejectClose = true, oldSchema = true } = {}) {
  const server = { id: 7, provider: "linode", linode_id: 91, billing_service_id: "meter", owner_id: "owner", status: "running" };
  let deleted = false, dispatches = 0;
  const marks = [];
  const db = {
    from() { return this; }, select() { return this; }, eq() { return this; },
    update(patch) { this.patch = patch; return this; },
    async maybeSingle() {
      if (!this.patch) return { data: server };
      const patch = this.patch;
      this.patch = null;
      marks.push(patch);
      if (rejectMarker) return { error: { code: "08000", message: "simulated failure" } };
      if (oldSchema && patch.status === "destroyed") {
        return { error: { code: "23514", message: "violates check constraint servers_status_check" } };
      }
      Object.assign(server, patch);
      return { data: { id: server.id } };
    },
    delete() { deleted = true; return this; },
  };
  const deps = {
    "@/lib/supabase/server": { createWorkerClient: async () => db },
    "@/lib/services/compute/providers/linode/lifecycle": {
      deleteLinodeInstance: async () => { dispatches++; },
    },
    "@/config/billing-flow": {
      closeActiveBilling: async () => {
        if (rejectClose) throw Error("simulated failed meter closure");
      },
    },
  };
  const src = readFileSync(resolve(__dirname, "../../lib/services/compute/server-lifecycle.ts"), "utf8");
  const output = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const mod = {};
  new Function("exports", "require", output.outputText)(mod, name => deps[name] ?? {});
  return { server, marks, destroy: () => mod.destroyServer(7), retry: () => { rejectClose = false; },
    deleted: () => deleted, dispatches: () => dispatches };
}

async function main() {
  const old = fixture();
  const pending = await old.destroy();
  assert.equal(pending.success, true);
  assert.equal(pending.cleanupPending, true);
  assert.equal(old.server.status, "error");
  assert.ok(old.server.billing_end);
  assert.equal(old.marks[0].billing_end, old.marks[1].billing_end);
  assert.equal(old.deleted(), false);
  old.retry();
  assert.equal((await old.destroy()).success, true);
  assert.equal(old.deleted(), true);
  assert.equal(old.marks.length, 2);
  assert.equal(old.dispatches(), 1);

  const current = fixture({ oldSchema: false });
  assert.equal((await current.destroy()).cleanupPending, true);
  assert.equal(current.server.status, "destroyed");
  assert.equal(current.deleted(), false);

  const both = fixture({ rejectMarker: true });
  assert.equal((await both.destroy()).success, false);
  assert.equal(both.deleted(), false);
  assert.equal(both.marks.length, 1);

  const unavailable = fixture({ rejectMarker: true, rejectClose: false });
  assert.equal((await unavailable.destroy()).cleanupPending, true);
  assert.equal(unavailable.deleted(), false);
  console.log("PASS confirmed deletion, both schemas, retained cutoff, safe retry and unapplied billing stop");
}
main().catch(e => { console.error(e); process.exitCode = 1; });
