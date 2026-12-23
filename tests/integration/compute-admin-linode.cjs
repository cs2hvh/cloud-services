// From the separate admin checkout: node tests/integration/compute-admin-linode.cjs
// Local rows, provider responses and session gate only. No Next server, .env,
// credentials, remote APIs, cache writes or database connections.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const { JSDOM } = require("jsdom");

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://fixture.invalid/" });
for (const key of ["window", "document", "HTMLElement", "Node", "MutationObserver", "Event", "MouseEvent"]) {
  global[key] = dom.window[key];
}
const React = require("react");
const h = React.createElement;
const root = path.resolve(__dirname, "../..");
const api = "apps/admin/app/api/admin/linode/";
const ui = "apps/admin/components/admin/linode/";
let authorized = false, reads = 0, probeCalls = 0, failure = "", writes = 0;
const events = [], calls = [];
const recent = new Date().toISOString();
const prior = new Date(Date.now() - 45 * 60_000).toISOString();
const stale = new Date(Date.now() - 4 * 3_600_000).toISOString();
const owner = "ae9c9193-440c-423c-8ff5-bd7d0a9f01d6";

function type(id, group = "standard", changes = {}) {
  return {
    id, class: group, label: id, vcpus: 2, memory_mb: 4096, disk_mb: 81920, transfer_gb: 2000,
    hourly_usd: "0.016", region_prices: [], backups_hourly_usd: "0.002",
    is_active: true, synced_at: recent, ...changes,
  };
}
const g6 = type("g6-standard-2");
const g7 = type("g7-highmem-1", "highmem", {
  region_prices: [{ id: "us-east", hourly: 0.03, backups_hourly: 0.01, unrelated: "omit-me" }],
});
const g8 = type("g8-dedicated-4", "dedicated");
const extra = type("g9-future-1", "future");
const types = [g6, g7, g8, extra, type("g8-gpu-1","gpu"), type("disabled","premium",{ is_active: false })];
const regions = ["us-east","us-west","eu-west","ap-south"].map((id,i) => ({
  id, label: ["Newark","Fremont","London","Singapore"][i], status:"ok", country:"US",
  capabilities:["Linodes","Backups"], is_active: i !== 3, synced_at:recent,
}));
regions.push({ ...regions[0], id:"storage-only", label:"Storage only", capabilities:["Object Storage"] });
const check = (region_id, type_id, available, checked_at = recent) => ({ region_id, type_id, available, checked_at });
const reports = [
  ...Array.from({length: 501}, (_,i) => check("retired", "old-" + i, true)),
  check("us-east", g6.id, false), check("us-east", g7.id, true), check("us-east", g8.id, true, prior),
  check("us-east", extra.id, null), check("us-west", g6.id, true),
  check("us-west", g7.id, false, stale), check("eu-west", g7.id, false),
  check("us-east", "disabled", true), check("us-east","g8-gpu-1",true),
];
const pricing = [{ type_id:g7.id, markup_pct:1.25, floor_per_hour_usd:0.05, is_active:true }];
const servers = Array.from({length:26}, (_,i) => ({
  id:i+1, name:"web-" + i, owner_email:"ops+demo@example.test", owner_id:owner, linode_id:900+i,
  provider:"linode", status:"stopped", location:"us-east", plan_slug:"linode:"+g7.id,
  hourly_cost:0.05, backups_enabled:i === 1 ? null : true, billing_end:null,
  unrelated:"omit-me",
}));
const tables = {
  linode_types: types, linode_pricing: pricing, linode_regions: regions, linode_region_availability: reports,
  servers: [...servers, { ...servers[0], billing_end:recent }, { ...servers[0], provider:"proxmox" }],
  linode_images: [{ id:"linux", label:"Linux", vendor:"Example", is_public:true, is_active:true, size_mb:1024 },
    { id:"private", label:"omit-me", is_public:false }],
};

function from(table) {
  assert.ok(Object.hasOwn(tables,table), table);
  reads++;
  let rows = tables[table].slice(), patch, head = false;
  const reply = (data) => failure === table ? { data:null, error:{message:"omit-me"} } :
    { data, count:rows.length, error:null };
  return {
    select(fields, options) {
      assert.ok(!fields.includes("*"));
      head = !!options?.head;
      if (table === "servers") {
        assert.match(fields,/backups_enabled:details->linode->backups_enabled/);
        assert.doesNotMatch(fields,/billing_service_id|,details,|,ip,/);
      }
      return this;
    },
    eq(k,v) { rows = rows.filter(r => r[k] === v); return this; },
    gte(k,v) { rows = rows.filter(r => r[k] >= v); return this; },
    lte(k,v) { rows = rows.filter(r => r[k] <= v); return this; },
    is(k,v) { return this.eq(k,v); },
    in(k,v) { rows = rows.filter(r => v.includes(r[k])); return this; },
    or(expression) { assert.match(expression,/name\.ilike/); return this; },
    order() { return this; },
    range(a,b) {
      if (a > 0 && failure === "late-page" && table === "linode_region_availability") return {data:null,error:{message:"omit-me"}};
      return reply(rows.slice(a,b+1));
    },
    update(values) { patch = values; return this; },
    async upsert(values) {
      const existing = rows.find(r => r.type_id === values.type_id);
      assert.ok(existing); Object.assign(existing,values); writes++;
      return reply(null);
    },
    maybeSingle() {
      if (patch && rows[0]) { Object.assign(rows[0],patch); writes++; }
      return reply(rows[0] ?? null);
    },
    then(resolve) {
      if (patch) { for (const item of rows) Object.assign(item,patch); writes++; }
      resolve(reply(head ? null : rows));
    },
  };
}

const bindings = {
  react:React, "react/jsx-runtime":require("react/jsx-runtime"),
  "lucide-react": require("lucide-react"),
  "next/link":{ __esModule:true, default:({prefetch,...props})=>h("a",props) },
  "sonner": { toast:{success(){},error(){},info(){}} },
  "@/lib/utils":{cn:(...args)=>args.filter(Boolean).join(" ")},
  "@/components/ui/button": { Button:({variant,size,...props})=>h("button",props) },
  "@/components/ui/switch": { Switch:({onCheckedChange,...props})=>h("input",{
    ...props, type:"checkbox", onChange:e=>onCheckedChange(e.target.checked),
  }) },
  "@/components/ui/confirm": {useConfirm:()=>async()=>false},
  "@/lib/supabase/auth":{ requireAdmin:async()=>({ok:authorized,userId:"admin"}) },
  "@/lib/supabase/server":{ createServiceClient:async()=>({from}) },
  "@/lib/services/linode/client":{LinodeClient:{
    get:async path=>{assert.equal(path,"/profile");probeCalls++;return{username:"omit-me",restricted:true};},
    getAllPages:async path=>{assert.equal(path,"/linode/types");return [g6,g7];},
  }},
  "@/lib/admin/platform-settings":{getComputeProvider:async()=>"linode",getLinodeDeployEnabled:async()=>true},
  "@/lib/audit":{AuditLogService:{create:async entry=>events.push(entry)}},
  "@/lib/services/linode/catalog-sync":{syncLinodeCatalog:async()=>({regions:4,types:6,availabilityPairs:9,backupOverrides:1,availabilityFailures:[]})},
  "@/lib/redis":{redis:{set:async()=>"OK",eval:async()=>1}},
};

const cache = new Map();
function load(name) {
  if (Object.hasOwn(bindings,name)) return bindings[name];
  if (cache.has(name)) return cache.get(name);
  const id = name.replace(/^@admin\//,"apps/admin/").replace(/^@\//,"");
  assert.ok(id.startsWith(api) || id.startsWith(ui) || [
    "lib/pricing/linode-catalog","lib/services/linode/regional-prices","apps/admin/components/stat-card","apps/admin/components/page-header","apps/admin/lib/chart-theme",
  ].includes(id), "Unexpected dependency: "+id);
  const file = [id,id+".ts",id+".tsx"].map(p=>path.resolve(root,p)).find(f=>fs.existsSync(f) && fs.statSync(f).isFile());
  assert.ok(file,id);
  const result=ts.transpileModule(fs.readFileSync(file,"utf8"),{
    fileName:file,reportDiagnostics:true,compilerOptions:{
      target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true,
    },
  });
  assert.equal(result.diagnostics.length,0,id);
  const exports={};
  new Function("exports","require",result.outputText)(exports,dep=>load(dep.startsWith(".")?path.posix.join(path.posix.dirname(id),dep):dep));
  cache.set(name,exports);
  return exports;
}

const routes=Object.fromEntries(["plans","regions","images","status","instances","sync"].map(n=>[n,load(api+n+"/route")]));
global.fetch=async (url,opts={})=>{
  assert.ok(url.startsWith("/api/admin/linode/"),"Unexpected request");
  const route=url.slice("/api/admin/linode/".length).split("?")[0];
  calls.push(url);
  return routes[route][opts.method || "GET"](new Request("https://fixture.invalid"+url,opts));
};
const get=async path=>global.fetch("/api/admin/linode/"+path);
const patch=body=>global.fetch("/api/admin/linode/plans",{method:"PATCH",body:JSON.stringify(body)});
async function run() {
  for(const route of Object.values(routes)) {
    for(const handler of Object.values(route).filter(v=>typeof v==="function")) {
      assert.equal((await handler(new Request("https://fixture.invalid/"))).status,403);
    }
  }
  assert.equal(reads+probeCalls+writes,0);
  console.log("PASS role gates precede catalog, profile, server and mutation access");
  authorized=true;
  const status = await (await get("status")).json();
  assert.equal(status.catalog.images,1);
  assert.equal(status.catalog.regions,5);
  assert.equal(status.catalog.enabledRegions,3);
  assert.equal(status.catalog.listedTypes,4);
  assert.deepEqual(status.catalog.coverage,{available:2,sold_out:2,unknown:10,stale:2});
  assert.equal(status.token.restricted,true);
  assert.doesNotMatch(JSON.stringify(status),/omit-me|owner_email|username|accountEmail/);
  const {regions: locations}=await (await get("regions")).json();
  const east=locations.find(r=>r.id==="us-east");
  assert.deepEqual(east.stock,{available:1,sold_out:1,unknown:1,stale:1});
  assert.equal(east.by_generation.G6.sold_out,1);
  assert.equal(east.by_generation.G7.available,1);
  assert.equal(east.by_generation.G8.stale,1);
  assert.equal(east.high_memory.available,1);
  assert.equal(locations.find(r=>r.id==="ap-south").stock.unknown,4);
  const coverage=await (await get("plans?type_id=g7-highmem-1")).json();
  assert.equal(coverage.coverage.length,4);
  assert.deepEqual(coverage.coverage.map(r=>r.stock),["available","stale","sold_out","unknown"]);
  assert.equal(coverage.coverage[0].backups_hourly_usd,0.01);
  assert.doesNotMatch(JSON.stringify(coverage),/omit-me|capabilities|region_prices|owner_email/);
  assert.equal((await get("plans?type_id=missing")).status,404);
  assert.equal((await get("plans?type_id=g6&region=us-east")).status,400);
  const plans=await (await get("plans?region=us-east")).json();
  const high=plans.plans.find(p=>p.id===g7.id);
  assert.equal(high.resale_hourly_usd,0.05);
  assert.equal(high.resale_monthly_usd,36);
  assert.equal(high.backups_hourly_usd,0.01);
  assert.equal(high.regional_backup,true);
  assert.equal(high.family,"High memory");
  assert.equal(plans.plans.find(p=>p.class==="gpu").excluded,true);
  assert.doesNotMatch(JSON.stringify(plans),/omit-me|region_prices/);
  assert.equal((await get("plans?region=invalid")).status,400);
  console.log("PASS complete 500+ pair pagination, exact G6/G7/G8 counts and independent high-memory coverage");
  const {ratesFor,instanceView} = load(api+"catalog");
  const {resale, generation, family}=load(ui+"catalog");
  assert.equal(generation("g10-highmem-2"),"G10");
  assert.equal(family({class:"high_memory",id:"test"}),"High memory");
  assert.equal(resale(high,1.25,0.05).combined,0.0625);
  assert.equal(ratesFor(g7,"us-west").hourly_usd,0.016);
  assert.equal(ratesFor({...g7,region_prices:[{id:"us-east",hourly:0}]},"us-east").hourly_usd,null);
  const {mergeBackupRates}=load("lib/services/linode/regional-prices");
  const merged=mergeBackupRates([{id:"east",hourly:0.08}],[{id:"east",hourly:0.02,monthly:12},{id:"west",hourly:0.01,monthly:6}]);
  assert.equal(merged[0].hourly,0.08);
  assert.equal(merged[0].backups_hourly,0.02);
  assert.equal(ratesFor({...g7,region_prices:merged},"west").hourly_usd,0.016);
  assert.equal(ratesFor({...g7,region_prices:merged},"west").backups_hourly_usd,0.01);
  assert.throws(()=>mergeBackupRates([], [{id:"east",hourly:-1}]));
  assert.equal((await patch({type_id:g7.id,markup_pct:0.95})).status,400);
  assert.equal((await patch({type_id:g7.id,floor_per_hour_usd:""})).status,400);
  assert.equal((await patch({type_id:"missing",is_active:true})).status,404);
  assert.equal(writes,0);
  assert.equal((await patch({type_id:g6.id,type_is_active:"false"})).status,400);
  assert.equal((await patch({type_id:g7.id,is_active:false})).status,200);
  assert.equal(pricing[0].is_active,false);
  assert.equal(pricing[0].markup_pct,1.25);
  assert.equal((await (await get("status")).json()).catalog.listedTypes,3);
  assert.equal((await patch({type_id:g7.id,is_active:true})).status,200);
  assert.equal((await patch({type_id:g6.id,type_is_active:false})).status,200);
  assert.equal(g6.is_active,false);
  assert.equal((await patch({type_id:g6.id,type_is_active:true})).status,200);
  assert.equal(g6.is_active,true);
  console.log("PASS regional overrides, backup-only regions, pricing floor, markup validation and compact data");
  const result=await get("instances?region=us-east&type=g7-highmem-1");
  assert.match(result.headers.get("cache-control"),/no-store/);
  const ledger=await result.json();
  assert.equal(ledger.total,26);assert.equal(ledger.instances.length,25);
  assert.equal((await (await get("instances?page=2")).json()).instances.length,1);
  assert.equal(ledger.instances[0].linode_hourly_usd,0.04);
  assert.equal(Math.round(ledger.instances[0].margin_pct),20);
  assert.equal(ledger.instances[1].margin_pct,null);
  assert.doesNotMatch(JSON.stringify(ledger),/unrelated|omit-me|billing_service_id|region_prices/);
  assert.equal(instanceView(servers[0],new Map([[g7.id,{...g7,synced_at:stale}]])).margin_pct,null);
  assert.equal((await get("instances?page=0")).status,400);
  for(const table of ["late-page","linode_pricing","linode_types","linode_regions"]) {
    failure=table;
    const response=await get("plans");
    assert.equal(response.status,503);
    assert.doesNotMatch(await response.text(),/omit-me/);
  }
  failure="";
  console.log("PASS scoped ledger, accurate margin, partial reads fail visibly, stale/unknown prices suppress margin");

  // The admin endpoint must rely on the shared sync for regional overrides.
  const savedWrites=writes;
  const syncResponse=await global.fetch("/api/admin/linode/sync",{method:"POST"});
  assert.equal(syncResponse.status,200);
  assert.equal((await syncResponse.json()).summary.backupOverrides,1);
  assert.equal(writes,savedWrites);
  assert.equal(events.at(-1).metadata.operation,"admin.linode.sync");
  const LinodeAdmin=load(ui+"linode-admin").default;
  const {createRoot}=require("react-dom/client");
  const {act}=React;
  global.IS_REACT_ACT_ENVIRONMENT=true;
  const view=createRoot(document.body.appendChild(document.createElement("main")));
  const find=(selector,label)=>{
    const result=Array.from(document.querySelectorAll(selector)).find(el =>
      label.test(el.getAttribute("aria-label") ?? el.textContent.trim()));
    assert.ok(result,"Missing "+selector+" "+String(label)+" in "+document.body.textContent.slice(0,500));
    return result;
  };
  const btn=pattern=>find("button",pattern);
  const click=async pattern=>act(async()=>btn(pattern).click());
  const input=label=>find("label",label).querySelector("select,input");
  const set=async (label,value)=>act(async()=>{
    const field=input(label);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field),"value").set.call(field,value);
    field.dispatchEvent(new Event(field.tagName==="SELECT"?"change":"input",{bubbles:true}));
  });
  try {
    await act(async()=>view.render(h(LinodeAdmin)));
    assert.match(document.body.textContent,/Profile check passed/);
    await click(/Compare regions/);
    await click(/Newark · High memory/);
    assert.match(document.body.textContent,/1 of 6/);
    assert.equal(input(/^Region/).value,"us-east");
    assert.equal(input(/^Family/).value,"High memory");
    await set(/^Generation/,"G6");
    assert.match(document.body.textContent,/No types match/);
    await set(/^Generation/,"G7");
    await set(/^Stock/,"unknown");
    assert.match(document.body.textContent,/No types match/);
    await set(/^Stock/,"available");
    await click(/g7-highmem-1/);
    assert.match(document.body.textContent,/\$0\.06250\/h/);
    await click(/Compare stock and prices by region/);
    assert.match(document.body.textContent,/4 of 4 regions/);
    await set(/^Regional reports/,"stale");
    assert.match(document.body.textContent,/1 of 4 regions/);
    assert.match(document.body.textContent,/Fremont · us-west/);
    await set(/^Regional reports/,"available");
    await set(/^Hourly floor/,"");
    assert.equal(btn(/Save rates/).disabled,true);
    await set(/^Hourly floor/,"0.05");
    await set(/^Markup multiplier/,"1.5");
    assert.match(document.body.textContent,/\$0\.06500/);
    await click(/Save rates/);
    assert.equal(pricing[0].markup_pct,1.5);
    assert.equal(events.at(-1).metadata.operation,"admin.linode.plan.update");
    await click(/Inspect instances/);
    assert.equal(find("a",/^web-0$/).getAttribute("href"),"/servers?vm=1");
    assert.equal(find("a",/^ops\+demo@example\.test$/).getAttribute("href"),"/users/"+owner);
    await click(/^Next$/);
    assert.match(document.body.textContent,/26–26 of 26 instances/);
    await click(/^Images$/);
    assert.match(document.body.textContent,/1 of 1 public images/);
    assert.doesNotMatch(document.body.textContent,/omit-me/);
    failure="late-page";
    await click(/^Plans$/);
    assert.match(document.body.textContent,/Unable to verify/);
    failure="";
    await click(/^Retry$/);
    assert.match(document.body.textContent,/6 of 6 types/);
    console.log("PASS operator workflow from overview to region, filters, draft, audited save, VM and owner drilldowns");
  } finally { await act(async()=>view.unmount()); }
}

run().catch(e=>{console.error(e.message.slice(0,900),e.stack.split("\n").slice(-7).join("\n"));process.exitCode=1;})
  .finally(()=>dom.window.close());
