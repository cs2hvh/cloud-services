// Offline, read-only contract and operator panel checks. No service credentials.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");

function load(file, modules) {
  const result = ts.transpileModule(fs.readFileSync(path.join(__dirname, "../..", file), "utf8"), {
    fileName: file, reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  });
  assert.deepEqual(result.diagnostics, []);
  const exports = {};
  new Function("exports", "require", result.outputText)(exports, name => modules[name] || {});
  return exports;
}

async function main() {
  const owner = "efadb77b-3b72-4bf2-8f50-817777ad9e11";
  const other = "9331c224-8382-49d0-8a23-65193c59ccbe";
  const now = Date.parse("2026-12-23T07:00:00Z");
  const ago = minutes => new Date(now - minutes * 60000).toISOString();
  const hold = (state, minutes, label, owner_id = owner) => ({
    label, owner_id, state, amount: "0.007500", id: "hold-private", request_key: "private-hash",
    created_at: ago(minutes), released_at: state === "held" ? null : ago(1),
  });
  let records = [
    hold("review", 8, "review-vm"), hold("held", 76, "expired-vm"),
    hold("completed", 85, "not-open"), hold("failed", 90, "not-owed"),
    hold("held", 75, "boundary"), hold("held", 74, "in-progress"), hold("held", 81, "second-vm", other),
  ];
  let admin = false, error = null, reads = 0;
  const db = {
    from(table) {
      assert.equal(table, "compute_provision_holds");
      reads++;
      let rows = [...records];
      const order = [];
      return {
        select(columns, opts) {
          assert.equal(columns, "owner_id,label,amount,state,created_at,released_at");
          assert.deepEqual(opts, { count: "exact" });
          return this;
        },
        or(filter) {
          assert.equal(filter, "state.eq.review,and(state.eq.held,created_at.lt." + ago(75) + ")");
          rows = rows.filter(r => r.state === "review" || (r.state === "held" && r.created_at < ago(75)));
          return this;
        },
        eq(key, value) { assert.equal(key, "owner_id"); rows = rows.filter(r => r.owner_id === value); return this; },
        order(key) { order.push(key); return this; },
        async range(from, to) {
          assert.deepEqual(order, ["state", "created_at", "id"]);
          rows.sort((a, b) => a.state.localeCompare(b.state) || a.created_at.localeCompare(b.created_at));
          return { error, data: error ? null : rows.slice(from, to + 1), count: rows.length };
        },
      };
    },
  };
  const modules = {
    "next/server": { NextResponse: Response },
    "@/lib/supabase/auth": { requireAdmin: async () => ({ ok: admin }) },
    "@/lib/supabase/server": { createServiceClient: async () => db },
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { default: "a" },
  };
  modules["../inventory"] = load("apps/admin/app/api/admin/servers/inventory.ts", modules);
  const route = load("apps/admin/app/api/admin/servers/holds/route.ts", modules);
  const { HoldRows } = load("apps/admin/components/servers/provision-holds.tsx", modules);
  const read = (query = "") => route.GET(new Request("https://example.org/api/admin/servers/holds?" + query));
  const render = report => renderToStaticMarkup(React.createElement(HoldRows, { report }));

  assert.deepEqual(Object.keys(route).sort(), ["GET", "dynamic"]);
  assert.equal((await read()).status, 403);
  admin = true;
  assert.equal((await read("owner=bad")).status, 400);
  assert.equal((await read("page=-1")).status, 400);
  assert.equal(reads, 0);
  const previous = Date.now;
  Date.now = () => now;
  try {
    const result = await read("owner=" + owner);
    assert.equal(result.status, 200);
    assert.match(result.headers.get("Cache-Control"), /no-store/);
    const report = await result.json();
    assert.equal(report.pagination.total, 2);
    assert.deepEqual(report.data.map(r => [r.state, r.label, r.age_minutes, r.amount]), [
      ["held", "expired-vm", 76, 0.0075], ["review", "review-vm", 8, 0.0075],
    ]);
    assert.doesNotMatch(JSON.stringify(report), /request_key|private-hash|hold-private|second-vm/);
    const html = render(report);
    for (const value of ["Still held", "Released", "review VM", "1h 16m", "$0.0075", "/users/" + owner]) assert.ok(html.includes(value), value);
    assert.equal((await (await read()).json()).pagination.total, 3);
    records = Array.from({ length: 14 }, (_, i) => hold("held", i + 100, "batch-" + i));
    const tail = await (await read("page=2")).json();
    assert.equal(tail.pagination.totalPages, 2);
    assert.equal(tail.data.length, 4);
    records = [];
    assert.match(render(await (await read()).json()), /No overdue/);
    for (const code of ["42P01", "PGRST205"]) {
      error = { code };
      const missing = await (await read()).json();
      assert.equal(missing.available, false);
      assert.match(render(missing), /not installed/);
      assert.doesNotMatch(render(missing), /No overdue/);
    }
    error = { code: "OTHER" };
    assert.equal((await read()).status, 503);
    assert.match(render(null), /verify provisioning holds/);
    console.log("PASS admin hold diagnostics: role gate, exact 75-minute boundary, owner, pagination, redaction, SSR, missing table and read failure.");
  } finally {
    Date.now = previous;
  }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
