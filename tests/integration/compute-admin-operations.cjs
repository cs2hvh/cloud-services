// Run from the admin checkout. Set VM_LEASE_SQL to the matching web migration.
// Uses only local fixtures with @electric-sql/pglite, TypeScript and React installed.
const ts = require("typescript");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { PGlite } = require("@electric-sql/pglite");

function load(file, bindings = {}) {
  const js = ts.transpileModule(fs.readFileSync(path.resolve(__dirname,"../..",file),"utf8"), {
    fileName: file, reportDiagnostics:true,
    compilerOptions: { target:ts.ScriptTarget.ES2022, module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX },
  });
  assert.equal(js.diagnostics.length,0, file);
  const exports={};
  new Function("exports","require",js.outputText)(exports,name=>bindings[name] ?? (name==="react/jsx-runtime"?require(name):{}));
  return exports;
}
async function main() {
  const pg = new PGlite();
  await pg.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create table public.servers(id bigint primary key,status text);
    insert into public.servers values(7,'running');
  `);
  await pg.exec(fs.readFileSync(process.env.VM_LEASE_SQL || path.resolve(__dirname,'../../supabase/migrations/20261222145900_compute_vm_mutation_locks.sql'),'utf8'));
  const dbRow={id:7,provider:"linode",linode_id:91,status:"running",owner_email:"private@example.test",location:"east",plan_slug:"linode:small",billing_service_id:"private-meter",hourly_cost:0.05,backups_enabled:true};
  const plans=[{ id:"small", hourly_usd:0.016, backups_hourly_usd:0.02, region_prices:[{id:"east", hourly:0.03, backups_hourly:0.01}],synced_at:"2026-11-01T00:00:00Z" }];
  const tables={servers:[dbRow],linode_types:plans,service_meters:[{service_id:"private-meter"}]};
  let authorized=false, events=[], destroy=0, requests=[], tasks=[], locked=0, releases=0, rpcDown=false, lookupDown=false;
  let currentStatus="shutting_down";
  const db={
    schema(){return this},
    from(name) {
      return {
        select(){return this}, eq(){return this},is(){return this},order(){return this},update(value){this.patch=value;return this},
        async range(from,to){return {data:tables[name].slice(from,to+1)}},
        async maybeSingle(){if(lookupDown)return {error:{message:"failed"}}; if(this.patch)Object.assign(dbRow,this.patch);return {data:dbRow}},
      };
    },
    async rpc(name,p) {
      if(rpcDown) return {error:{message:'DB unavailable'}};
      let data;
      if(name==="claim_vm_mutation") {
        locked++;
        data=(await pg.query("select public.claim_vm_mutation($1,$2,$3,$4) as result",[p.p_server_id,p.p_kind,p.p_token,p.p_seconds])).rows[0].result;
      }else {
        assert.equal(name,"release_vm_mutation");
        releases++;
        await pg.query("select public.release_vm_mutation($1,$2)", [p.p_server_id,p.p_token]);
      }
      return {data,error:null};
    },
  };
  const bindings={
    "node:crypto":require("node:crypto"),
    "next/server":{NextResponse: Response, after: fn => tasks.push(fn)},
    "@/lib/supabase/auth":{requireAdmin:async()=>({ok:authorized,userId:"admin"})},
    "@/lib/supabase/server":{createServiceClient:async()=>db},
    "@/lib/audit":{AuditLogService:{create:async e=>events.push(e)}},
    "@/lib/services/linode/client":{LinodeClient:{request:async(...args)=>{requests.push(args);return args[0]==="GET"?{id:91,status:currentStatus}:{};}}},
    "@/lib/services/compute/server-lifecycle":{destroyServer:async()=>{destroy++;return {success:true}}},
    "@/lib/pricing/linode-catalog":{HOURS_PER_MONTH:720},
  };
  bindings["@admin/lib/compute-costs"]=load("apps/admin/lib/compute-costs.ts",bindings);
  bindings["@admin/lib/compute-mutations"]=load("apps/admin/lib/compute-mutations.ts",bindings);
  const costs=load("apps/admin/app/api/admin/linode/costs/route.ts",bindings).GET;
  const power=load("apps/admin/app/api/admin/servers/[id]/power/route.ts",bindings).POST;
  const remove=load("apps/admin/app/api/admin/servers/[id]/route.ts",bindings).DELETE;
  const panel=load("apps/admin/components/servers/cost-panel.tsx",bindings).CostPanel;
  for(const file of ["apps/admin/components/servers/fleet.tsx","apps/admin/components/servers/servers-table.tsx","lib/services/linode/client.ts"]) load(file,bindings);
  const req={json:async()=>({action:"stop"}),headers:new Headers()};
  const ctx={params:Promise.resolve({id:"7"})};
  const leaseCount=async()=>+(await pg.query("select count(*) n from public.compute_vm_leases")).rows[0].n;
  for(const fn of [costs,power,remove]) assert.equal((await fn(req,ctx)).status,403);
  assert.equal(locked,0);
  authorized=true;
  const result=await costs();
  assert.equal(result.status,200);
  assert.match(result.headers.get('cache-control'),/no-store/);
  const report=await result.json();
  assert.equal(report.summary.estimated_margin_pct,20);
  assert.equal(report.summary.monthly.estimated_cost_usd,28.8);
  assert.equal(report.summary.monthly.estimated_gross_profit_usd,7.2);
  assert.doesNotMatch(JSON.stringify(report),/private-meter|private@example|owner_email|linode_id/);
  const render=(costs,loading=false)=>renderToStaticMarkup(React.createElement(panel,{costs,loading,retry:()=>{}}));
  assert.match(render(report.summary),/\$7\.20/);
  assert.match(render(null),/Cost data unavailable/);
  assert.match(render(null,true),/Matching active meters/);
  tables.service_meters=[];
  const incomplete=(await (await costs()).json()).summary;
  assert.equal(incomplete.estimated_margin_pct,null);
  assert.equal(incomplete.missing_meter,1);
  assert.doesNotMatch(render(incomplete),/\$0\.00/);
  rpcDown=true;
  for(const fn of [remove,power]) assert.equal((await fn(req,ctx)).status,503);
  assert.equal(requests.length,0);assert.equal(destroy,0);
  rpcDown=false;
  const external=await db.rpc("claim_vm_mutation",{p_server_id:7,p_kind:"resize",p_token:"00000000-0000-0000-0000-000000000007",p_seconds:120});
  assert.equal(external.data,"acquired");
  for(const fn of [remove,power]) assert.equal((await fn(req,ctx)).status,409);
  assert.equal(requests.length,0);assert.equal(destroy,0);
  assert.equal(await leaseCount(),1);
  await db.rpc("release_vm_mutation",{p_server_id:7,p_token:"00000000-0000-0000-0000-000000000007"});
  await pg.exec("create table public.compute_volumes(server_id bigint);insert into public.compute_volumes values (7)");
  assert.equal((await remove(req,ctx)).status,409);assert.equal(destroy,0);
  await pg.exec("delete from public.compute_volumes");
  const pending=await power(req,ctx);
  assert.equal(pending.status,202);
  assert.equal((await pending.json()).pending,true);
  assert.equal(dbRow.status,"running");assert.equal(await leaseCount(),1);
  assert.equal((await remove(req,ctx)).status,409);assert.equal(destroy,0);
  assert.equal(requests[0][3].retry,false);
  currentStatus="offline";
  await tasks.shift()();
  assert.equal(await leaseCount(),0);
  assert.equal(dbRow.status,"stopped");
  assert.equal((await remove(req,ctx)).status,200);assert.equal(destroy,1);
  assert.equal(await leaseCount(),0);
  lookupDown=true;
  assert.equal((await remove(req,ctx)).status,503);assert.equal(destroy,1);
  assert.equal(await leaseCount(),0);
  await pg.close();
  console.log("PASS pinned admin fixture: TS transpilation, operator gates, aggregate pricing, SSR panel, busy/missing RPC, volume dependencies, power verification, concurrent deletion, lease release, failed lookup.");
}
main().catch(e=>{console.error(e);process.exitCode=1;});
