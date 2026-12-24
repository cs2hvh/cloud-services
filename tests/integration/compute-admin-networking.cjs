// Offline operator acceptance. The API routes, client forms and projection
// are real. The session, PostgREST and audit sink are disposable adapters.
const assert = require("node:assert/strict");
const path = require("node:path"), fs = require("node:fs"), ts = require("typescript");
const { JSDOM } = require("jsdom");
const dom = new JSDOM("<html><body><div id='app'></div></body></html>", {url:"https://fixture.invalid/servers/networking"});
for (const key of ["window","document","HTMLElement","Node","Event","MutationObserver","FormData"]) global[key] = dom.window[key];
global.IS_REACT_ACT_ENVIRONMENT = true;
const React = require("react"), h=React.createElement, {act}=React;
const { createRoot } = require("react-dom/client");
const { renderToStaticMarkup } = require("react-dom/server");
const base="apps/admin/app/api/admin/networking/";
const ui="apps/admin/components/networking/";
const owner="f412db02-ce5d-49b9-b9f4-96685c465b45";
const operator="32cc3d89-c94a-45e1-91d2-30e1eb11b74d";
const binding="660ae63d-59b4-44b8-9cd4-4632c94873f9";
const day="2026-11-28T12:59:00Z";
const scope={owner_id:owner,region:"us-east"};
const server={id:7,name:"web",provider:"linode",status:"stopped",location:"us-east",owner_id:owner,linode_id:992,billing_end:null};
const tables={
  servers:[server], user_profiles:[{id:owner,suspend:false}],
  linode_regions:[{id:"us-east",status:"ok",is_active:true,capabilities:["NodeBalancers"]}],
  compute_vm_network_resources:Array.from({length:28},(_,i)=>({id:"local-"+i,...scope,server_id:7,kind:"vpc",
    state:i<2?"review":"active",action:"create_vpc",updated_at:day,provider_ref:"redacted-id",meta:{data:"redacted-keys"}})),
  compute_vm_network_allowances:[{server_id:7,owner_id:owner,kind:"firewall",included:true,approved_by:"redacted-admin",
    created_at:day,config:{management:"redacted-source",port:22},servers:server}],
  compute_load_balancers:[{...scope,id:"lb-local",label:"checkout",state:"pending",updated_at:day,
    pending_action:"create",provider_id:120,inventory:{notes:"redacted-material"}}],
  compute_load_balancer_allowances:[{...scope,max_balancers:3,platform_funded:true,updated_at:day}],
  compute_network_admin_events:[{id:41,...scope,server_id:7,kind:"vpc",enabled:true,created_at:day,reason:"redacted-ticket"}]
};
const audit=[], writes=[];
let allowed=false, reads=0, dbError=null, writeError=null;
const db={
  from(name){
    reads++;assert.ok(Object.hasOwn(tables,name));
    let rows=[...tables[name]];
    return {
      select(fields){assert.doesNotMatch(fields,/\*|provider_ref|inventory|\bmeta\b/);return this;},
      eq(column,value){ rows=rows.filter(row=>column.split(".").reduce((r,k)=>r[k],row)===value);return this; },
      in(column,list){rows=rows.filter(row=>list.includes(row[column]));return this;},
      order(){return this;},
      range(first,last){return Promise.resolve({count:rows.length,data:rows.slice(first,last+1),error:dbError});},
      maybeSingle(){return Promise.resolve({data:rows[0]||null,error:dbError});},
      then(ok){ok({count:rows.length,data:rows,error:dbError});}
    };
  },
  rpc(method,args){writes.push({method,args});return Promise.resolve({data:writeError?null:99,error:writeError});}
};
const wrap=({children})=>h("div",null,children);
const mocks={
  "react":React,"react/jsx-runtime":require("react/jsx-runtime"),
  "node:crypto":require("node:crypto"),"zod":require("zod"),
  "@admin/lib/customer-data":{requireCustomerDataAccess:async()=>({ok:allowed,userId:operator,email:"qa@example.test"})},
  "@/lib/audit":{AuditLogService:{create:async data=>audit.push(data)}},
  "@/lib/supabase/server":{createServiceClient:async()=>db},
  "next/link":{__esModule:true,default:({prefetch,...props})=>h("a",props)},
  "next/navigation":{useSearchParams:()=>new URLSearchParams(window.location.search)},
  "@admin/components/page-header":{PageHeader:({title})=>h("h1",null,title)},
  "@/components/ui/button":{Button:({variant,size,asChild,children,...props})=>asChild?children:h("button",props,children)},
  "@/components/ui/dialog":Object.fromEntries(["Dialog","DialogContent","DialogDescription","DialogTitle","DialogHeader","DialogFooter"].map(k=>[k,wrap])),
};
function load(key){
  if(Object.hasOwn(mocks,key))return mocks[key];
  const file=key.replace(/^@admin\//,"apps/admin/");
  assert(file.startsWith(base)||file.startsWith(ui),"unexpected dependency "+key);
  const name=[file+".ts",file+".tsx"].map(f=>path.resolve(__dirname,"../..",f)).find(fs.existsSync);
  const result=ts.transpileModule(fs.readFileSync(name,"utf8"),{fileName:name,reportDiagnostics:true,
    compilerOptions:{jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}});
  assert.deepEqual(result.diagnostics,[]);
  const out={};
  new Function("exports","require",result.outputText)(out,dep=>load(dep.startsWith(".")?path.posix.join(path.posix.dirname(file),dep):dep));
  return mocks[key]=out;
}

const route=load(base+"route");
const url="https://fixture.invalid/api/admin/networking";
const headers={"content-type":"application/json","x-network-review":"confirmed"};
const get=search=>route.GET(new Request(url+"?"+search));
const send=(data,custom={})=>route.POST(new Request(url,{method:"POST",headers:{...headers,...custom},body:JSON.stringify(data)}));
const read=async query=>{const result=await get(query);assert.equal(result.status,200);return result.json();};
async function run(){
  assert.equal((await get("view=resources")).status,403);
  assert.equal((await send({})).status,403);assert.equal(reads+writes.length,0);
  allowed=true;
  for (const q of ["view=__proto__","view=resources&owner=*","view=bad","view=resources&kind=bad","view=changes&page=-1",
    "view=resources&vm=7&vm=8","view=balancers&vm=7","view=resources&unexpected=1","prepare=grant&kind=invalid&vm=7"])
    assert.equal((await get(q)).status,400,q);
  assert.equal(reads,0);
  const page=await read("view=resources&owner="+owner+"&region=us-east&vm=7&kind=vpc&page=2");
  assert.equal(page.total,28);assert.equal(page.rows.length,3);
  for(const view of ["resources","allowances","balancers","quotas","changes"]){
    const result=await read("view="+view);
    assert(result.rows.length>0);
    assert.doesNotMatch(JSON.stringify(result),/redacted|provider_ref|linode_id|inventory|approved_by/);
  }
  const review=await read("view=resources&state=review");
  assert.equal(review.total,2);
  const {RegistryTable,NetworkOperations}=load(ui+"operations");
  const markup=renderToStaticMarkup(h(RegistryTable,{view:"resources",items:review.rows,open:()=>{}}));
  assert.match(markup,/Verify first/);assert.match(markup,/servers\?vm=7/);assert(markup.includes("/users/"+owner));
  dbError={code:"42P01"};
  assert.equal((await get("view=resources")).status,503);dbError=null;
  console.log("PASS operator role gate, bounded filters, missing tables, pagination, redaction and VM / customer links");

  const prepare=kind=>read("prepare=grant&vm=7&kind="+kind);
  const v=await prepare("vpc");
  const adminGrant={type:"grant",vm:7,kind:"vpc",enabled:true,config:{firewall_id:28,firewall_binding:binding},
    acknowledged:true,funded:true,confirm:"web",reason:"Approval ref 41",revision:v.revision};
  for(const mutation of [{config:{firewall_id:-1}},{config:{firewall_binding:binding}},{admin:owner},{funded:false},
    {acknowledged:false},{owner},{reason:"no"},{kind:"__proto__"},{config:{arbitrary:true}}])
    assert.equal((await send({...adminGrant,...mutation})).status,400);
  assert.equal((await send(adminGrant,{"sec-fetch-site":"cross-site"})).status,403);
  assert.equal((await send({...adminGrant,confirm:"not this VM"})).status,409);
  server.linode_id=993;
  assert.equal((await send(adminGrant)).status,409);server.linode_id=992;
  tables.user_profiles[0].suspend=true;
  assert.equal((await send(adminGrant)).status,409);tables.user_profiles[0].suspend=false;
  const fw=await prepare("firewall");
  assert.doesNotMatch(JSON.stringify(fw),/redacted|linode_id|config"/);
  tables.compute_vm_network_allowances[0].config.port=2222;
  assert.equal((await send({...adminGrant,kind:"firewall",revision:fw.revision,config:{},enabled:false,funded:false})).status,409);
  assert.equal(writes.length,0);
  for (const [kind,config] of Object.entries({upgrade:{},vlan:{group:binding},reserved_ipv4:{},public_ipv4:{},private_ipv4:{},
    ipv6_range:{prefix:56},ipv4_share:{failover_ready:true},lb_node:{listener:1,balancer:7,binding,port:443},
    firewall:{management:"192.0.2.22/32",port:22,recovery_verified:true,allow_disable:false}})){
    const record=await prepare(kind);const res=await send({...adminGrant,kind,config,revision:record.revision});
    assert.equal(res.status,200,kind);
  }
  const approved=await send(adminGrant);
  assert.equal(approved.status,200);
  const write=writes.at(-1);
  assert.equal(write.method,"admin_set_vm_network_allowance");assert.equal(write.args.p_admin,operator);
  assert.equal(write.args.p_owner,owner);assert.equal(write.args.p_instance,992);assert.deepEqual(write.args.p_config,adminGrant.config);
  assert.doesNotMatch(JSON.stringify(audit),/redacted|firewall_binding|Approval ref/);
  assert.equal(audit.at(-1).metadata.receipt,99);
  writeError={code:"PGRST202"};assert.equal((await send(adminGrant)).status,503);
  writeError={code:"P0001"};assert.equal((await send(adminGrant)).status,409);writeError=null;
  const quota=await read("prepare=quota&region=us-east&owner="+owner);
  assert.equal(quota.used,1);assert.equal(quota.limit,3);
  const q={type:"quota",region:"us-east",owner,limit:2,confirm:owner,reason:"Budget approved",funded:true,acknowledged:true,revision:quota.revision};
  assert.equal((await send({...q,funded:false})).status,400);
  assert.equal((await send({...q,funded:false,limit:0})).status,409);
  assert.equal((await send(q)).status,200);assert.equal(writes.at(-1).args.p_expected,day);
  console.log("PASS typed VM and regional approvals, funding, stale target, recovery policy and receipts");

  const root=createRoot(document.getElementById("app"));
  global.fetch=(u,opts={})=>{
    const local=new Request(new URL(u,url),opts);
    assert.equal(new URL(local.url).origin,"https://fixture.invalid");
    return opts.method==="POST"?route.POST(local):route.GET(local);
  };
  const find=text=>[...document.querySelectorAll("button")].find(el=>el.textContent===text);
  const click=text=>act(async()=>{const target=find(text);assert(target,text);target.click();});
  await act(async()=>root.render(h(NetworkOperations)));
  try {
    const before=writes.length;
    await click("Manage VM allowance");
    const number=document.querySelector('input[type="number"]');
    await act(async()=>{Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype,"value").set.call(number,"7");number.dispatchEvent(new Event("input",{bubbles:true}));});
    await click("Review current approval");
    assert.match(document.body.textContent,/Provider default/);
    await click("Approve funding");
    assert.equal(writes.length,before);
    const fields=document.querySelectorAll('input[name="funded"],input[name="acknowledged"],input[name="policy"]');
    assert.equal(fields.length,3);
    await act(async()=>{
      fields.forEach(el=>el.click());
      document.querySelector('input[name="reason"]').value="Test reason 123";
      document.querySelector('input[name="confirm"]').value="web";
    });
    await click("Approve funding");
    assert.equal(writes.length,before+1);
    assert.match(document.body.textContent,/Saved approval #99/);
  } finally {await act(async()=>root.unmount());}
  console.log("PASS operator review form, no automatic write, mandatory checkboxes, exact name and visible receipt");
}
run().catch(error=>{console.error(error.stack);process.exitCode=1});
