// Local fixtures only. Run from the repo root with @electric-sql/pglite on NODE_PATH.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { PGlite } = require("@electric-sql/pglite");
const { transformSync } = require("esbuild");

const owner = randomUUID(), stranger = randomUUID(), ip = "192.168.153.7";
let signedIn = true, allowed = true, host, listener, node, rejectWrite = false, timeout = false;
const writes = [], audit = [];
let nextId = 8044;
const page = rows => ({ data:rows,page:1,pages:1,results:rows.length });
const pg = new PGlite();
const service = "lib/services/networking/load-balancers/";
const all = {};
const sql = file => readFileSync("supabase/migrations/" + file + ".sql","utf8");
const adapter = {
  from(table) {
    const args = [], where = [];
    let select = "*";
    const param = value => "$" + args.push(value);
    const query = async (limit = "") => {
      const results = await pg.query(`select ${select} from ${table} where ${where.join(" and ")} ${limit}`,args);
      return JSON.parse(JSON.stringify(results.rows));
    };
    return {
      select(fields) { select = fields.replace("meta:meta->managed_lb_id","meta->>'managed_lb_id' as meta"); return this; },
      eq(k,v) { where.push(k+"="+param(v)); return this; },
      neq(k,v) { where.push(k+"<>"+param(v)); return this; },
      is(k,v) { assert.equal(v,null); where.push(k+" is null"); return this; },
      in(k,v) { where.push(k+" in ("+v.map(param).join(",")+")"); return this; },
      order() { return this; },
      async maybeSingle() { return {data:(await query())[0]}; },
      async range(a,b) { return {data:await query(`limit ${b-a+1} offset ${a}`)}; },
    };
  },
  async rpc(name,params) {
    const args = Object.values(params);
    const q = Object.keys(params).map((k,i)=>k+" => $"+(i+1)).join(",");
    const result = await pg.query("select "+name+"("+q+") as value",args);
    return {data:result.rows[0].value};
  },
};

async function provider(method,path,body,options) {
  assert.equal(options.retry,false);
  if (host && path.includes('/8045')) path=path.replace('/8045','/8044');
  if (method==="GET") {
    if (path==="/regions/us-east") return {id:"us-east",status:"ok",capabilities:["NodeBalancers"]};
    if (path==="/networking/firewalls/settings") return {default_firewall_ids:{nodebalancer:null}};
    if (path==="/linode/instances/90") return {id:90,tags:["panel","owner:"+owner],region:"us-east",ipv4:[ip]};
    if (path==="/linode/instances/90/ips") return {ipv4:{private:[{type:"ipv4",linode_id:90,address:ip,public:false}]}};
    if (path==="/nodebalancers/8044") {
      if (!host) throw {code:"NOT_FOUND",status:404};
      return host;
    }
    if (path==="/nodebalancers") return page(host?[host]:[]);
    if (path==="/nodebalancers/8044/firewalls?page_size=500") return page([]);
    if (path==="/nodebalancers/8044/configs?page_size=500") return page(listener?[listener]:[]);
    if (path==="/nodebalancers/8044/configs/45/nodes?page_size=500") return page(node?[node]:[]);
    if (path==="/nodebalancers/8044/stats") return {data:{connections:[[Date.now(),0]],traffic:{in:[[Date.now(),12]],out:[]}}};
    throw new Error("Unexpected fixture read " + path);
  }
  writes.push([method,path]);
  if (rejectWrite) throw {status:400, message:"PRIVATE"};
  if (timeout) throw {code:"TIMEOUT", message:"PRIVATE"};
  if (method==="POST" && path==="/nodebalancers") return host={...body,id:nextId++,ipv4:"203.0.113.1",transfer:{in:0,out:41}};
  if (method==="PUT" && path==="/nodebalancers/8044") return Object.assign(host,body);
  if (method==="POST" && path==="/nodebalancers/8044/configs") return listener={...body,nodebalancer_id:host.id,id:45,ssl_key:"PRIVATE",ssl_fingerprint:body.protocol==="https"?"AB:CD":null};
  if (method==="PUT" && path.endsWith("/configs/45")) return Object.assign(listener,body);
  if (method==="POST" && path.endsWith("/configs/45/nodes")) return node={...body,id:56,nodebalancer_id:host.id,config_id:45,status:"UP"};
  if (method==="PUT" && path.endsWith("/nodes/56")) return Object.assign(node,body);
  if (method==="DELETE") {
    if (path.endsWith("/nodes/56")) node=null;
    else if(path.endsWith("/configs/45")) listener=null;
    else if(path==="/nodebalancers/8044") host=null;
    else throw new Error("Unexpected fixture delete");
    return {};
  }
  throw new Error("Unexpected fixture write");
}

const bindings = {
  "node:crypto":require("node:crypto"), "node:net":require("node:net"), zod:require("zod"),
  "@/lib/services/linode/client":{LinodeClient:{request:provider}},
  "@/lib/supabase/server":{createWorkerClient:async()=>adapter,createClient:async()=>({auth:{getUser:async()=>({data:{user:signedIn?{id:owner}:null}})}})},
  "@/lib/cooldown/userbased":{limitByUser:async()=>({allowed})},
  "@/lib/audit":{AuditLogService:{create:async value=>audit.push(value)}},
};
function load(name) {
  if (bindings[name]) return bindings[name];
  const file=name.replace(/^@\//,"").replace(/^\.\//,service);
  assert.ok(file.startsWith(service) || file==="lib/services/compute/mutation-lock" || file.startsWith("app/api/services/networking/load-balancers/"),file);
  if (!all[file]) {
    const mod={exports:{}};
    const code=transformSync(readFileSync(file+".ts","utf8"),{loader:"ts",format:"cjs",target:"node20"}).code;
    new Function("module","exports","require",code)(mod,mod.exports,load);
    all[file]=mod.exports;
  }
  return all[file];
}

async function run(){
  await pg.exec("create role service_role bypassrls;create role anon;create role authenticated;create schema auth;create table auth.users(id uuid primary key);create table servers(id bigint primary key, owner_id uuid,provider text,linode_id bigint,status text,name text,location text,billing_end timestamptz,customer_delete_started_at timestamptz);");
  await pg.exec(sql("20261222145900_compute_vm_mutation_locks"));
  await pg.exec(sql("20261222152000_compute_vm_network_resources"));
  await pg.exec(sql("20261224161000_compute_load_balancers"));
  await pg.query("insert into auth.users values($1),($2)",[owner,stranger]);
  await pg.query("insert into servers values(7,$1,'linode',90,'running','web','us-east',null,null),(8,$2,'linode',91,'running','other','us-east',null,null)",[owner,stranger]);
  await pg.query("insert into compute_vm_network_resources(server_id,owner_id,instance_id,region,kind,state,action,provider_ref) values(7,$1,90,'us-east','private_ipv4','active','add',$2)",[owner,ip]);
  await pg.exec("grant select on servers to service_role;set role authenticated");
  await assert.rejects(pg.query("select * from compute_load_balancers"),e=>e.code==="42501");
  await assert.rejects(pg.query("select reserve_compute_load_balancer($1,'us-east','site',0)",[owner]),e=>e.code==="42501");
  await pg.exec("reset role;set role service_role");
  const collection=load("app/api/services/networking/load-balancers/route");
  const detail=load("app/api/services/networking/load-balancers/[id]/route");
  const {handleForOwner}=load("./handler");
  const req=(body,query="")=>new Request("https://example.invalid/lbs"+query,body?{method:"POST",body:JSON.stringify(body),headers:{"content-type":"application/json"}}:{});
  let balancer;
  const item=(body,query="")=>detail[body?"POST":"GET"](req(body,query),{params:Promise.resolve({id:balancer.id})});
  async function act(values,status=200) {
    const res=await item({confirm:true,revision:balancer.revision,...values});
    const json=await res.json();
    assert.equal(res.status,status,JSON.stringify(json));
    assert.doesNotMatch(JSON.stringify(json),/PRIVATE|provider_id|owner_id|instance_id|ssl_key/);
    if(json.data?.balancer) balancer=json.data.balancer;
    return json.data;
  }
  const order={label:"web cluster",region:"us-east",client_conn_throttle:2,confirm:true};
  signedIn=false;assert.equal((await collection.GET(req())).status,401);signedIn=true;
  allowed=false;assert.equal((await collection.POST(req(order))).status,429);allowed=true;
  assert.equal((await collection.POST(req(order))).status,409);
  await pg.exec("reset role");
  await pg.query("insert into compute_load_balancer_allowances(owner_id,region,max_balancers,approved_by) values($1,'us-east',1,'fixture')",[owner]);
  await pg.exec("set role service_role");
  assert.equal((await collection.POST(req(order))).status,409);
  assert.equal(writes.length,0);
  await pg.exec("reset role;update compute_load_balancer_allowances set platform_funded=true;set role service_role");
  const created=await collection.POST(req(order));
  const result=await created.json();
  assert.equal(created.status,201,JSON.stringify(result));
  balancer=result.data.balancer;
  assert.equal((await collection.POST(req({...order,label:"second"}))).status,409);
  assert.equal((await handleForOwner(req(),stranger,balancer.id)).status,404);
  assert.equal((await handleForOwner(req(),owner,balancer.id)).status,200);
  assert.equal((await (await collection.GET(req())).json()).data.allowances[0].available,0);
  console.log("PASS SQL permissions, session, throttle, opt-in funding, owner-scoped create/detail, quota");
  const stale=balancer.revision;
  await act({action:"update",label:"web service",client_conn_throttle:4});
  await act({action:"delete",expected_label:balancer.label,revision:stale},409);
  const config={action:"listener.create",protocol:"http",port:80,algorithm:"roundrobin",stickiness:"http_cookie",check:"http",check_interval:10,check_timeout:3,check_attempts:3,check_path:"/health",check_passive:true};
  await act({...config,check_timeout:10},400);
  await act({...config,protocol:"https",ssl_cert:"PRIVATE",ssl_key:"PRIVATE"},400);
  await act({...config,protocol:"tcp",stickiness:"http_cookie"},400);
  await act(config);
  let response=await (await item()).json();
  assert.doesNotMatch(JSON.stringify(response),/PRIVATE|provider_id|nodebalancer_id|ssl_key|owner_id|instance_id|192\.168/);
  const listener_id=response.data.listeners[0].id;
  await act({...config,action:"listener.update",listener_id,algorithm:"leastconn"});
  assert.equal(listener.algorithm,"leastconn");
  await act({action:"delete",expected_label:balancer.label},409);
  const add={action:"backend.add",listener_id,server_id:7,weight:80,mode:"accept",port:8080};
  const before=writes.length;
  await act({...add,server_id:8},409);
  await act({...add,address:"192.168.0.1"},400);
  host.tags.push("owner:"+stranger);
  await act(add,409);
  host.tags.pop();
  assert.equal(writes.length,before);
  await act(add);
  assert.equal(node.address,ip+":8080");
  response=await (await item()).json();
  assert.equal(response.data.listeners[0].backends[0].status,"UP");
  const backend_id=response.data.listeners[0].backends[0].id;
  assert.equal((await pg.query("select state from compute_vm_network_resources where kind='lb_node'")).rows[0].state,"active");
  await act({action:"backend.update",listener_id,backend_id,weight:5,port:8080,mode:"drain"});
  assert.equal(node.weight,5);assert.equal(node.mode,"drain");
  await act({action:"listener.delete",listener_id,expected_port:80},409);
  node.address="192.168.0.45:8080";
  await act({action:"backend.remove",listener_id,backend_id},409);
  node.address=ip+":8080";
  await act({action:"backend.remove",listener_id,backend_id});
  assert.equal((await pg.query("select state from compute_vm_network_resources where kind='lb_node'")).rows[0].state,"removed");
  await act({action:"listener.delete",listener_id,expected_port:80});
  assert.equal((await (await item(null,"?view=metrics")).json()).data.connections[0][1],0);
  // Synthetic TLS metadata tests forwarding and redaction without keys or certificates.
  const tlsBody = { ...config, protocol:"https", port:443, ssl_cert:"-----BEGIN CERTIFICATE-----fixture", ssl_key:"-----BEGIN PRIVATE KEY-----fixture" };
  const cryptoMock={randomUUID,createPrivateKey:()=>({}),X509Certificate:class {
    validTo="2090-01-01T00:00:00Z";validFrom="2020-01-01T00:00:00Z";fingerprint="AB:CD";checkPrivateKey(){return true;}
  }};
  bindings["node:crypto"]=cryptoMock;
  // Each test module is isolated. Rebind the imports in the copy used for this case.
  for(const k of Object.keys(all)) delete all[k];
  const secure=load("./handler").handleForOwner;
  const certResult=await secure(req({...tlsBody,confirm:true,revision:balancer.revision}),owner,balancer.id);
  const certResponse=await certResult.json();
  assert.equal(certResult.status,200,JSON.stringify(certResponse));
  balancer=certResponse.data.balancer;
  const inventory=(await pg.query("select inventory from compute_load_balancers where id=$1",[balancer.id])).rows[0].inventory;
  assert.doesNotMatch(JSON.stringify([inventory,audit]),/PRIVATE|ssl_key|ssl_cert|BEGIN CERTIFICATE/);
  const secureView=await (await secure(req(),owner,balancer.id)).json();
  assert.doesNotMatch(JSON.stringify(secureView),/PRIVATE|ssl_key|ssl_cert|BEGIN CERTIFICATE/);
  assert.equal(secureView.data.listeners[0].fingerprint,"AB:CD");
  await act({action:"listener.delete",listener_id:secureView.data.listeners[0].id,expected_port:443});
  await act({action:"listener.create",protocol:"tcp",port:3306,algorithm:"roundrobin",stickiness:"none",check:"connection",check_interval:10,check_timeout:3,check_attempts:3,check_passive:true});
  const tcp=(await (await item()).json()).data.listeners[0];
  assert.equal(tcp.protocol,"tcp");
  await act({action:"listener.delete",listener_id:tcp.id,expected_port:3306});
  await act({action:"delete",expected_label:"wrong"},409);
  await act({action:"delete",expected_label:balancer.label});
  assert.equal((await (await collection.GET(req())).json()).data.allowances[0].available,1);
  console.log("PASS listener and backend lifecycle, health validation, secret filtering, VM and address ownership, drift, removal, metrics and delete");
  rejectWrite=true;
  assert.equal((await collection.POST(req(order))).status,409);
  rejectWrite=false;
  assert.equal((await (await collection.GET(req())).json()).data.allowances[0].available,1);
  const rebuilt=await collection.POST(req(order));
  balancer=(await rebuilt.json()).data.balancer;
  await act(config);
  const newConfig=(await (await item()).json()).data.listeners[0].id;
  timeout=true;
  const attempts=writes.length;
  await act({...add,listener_id:newConfig},502);
  assert.equal(writes.length,attempts+1);
  const held=(await (await item()).json()).data;
  assert.equal(held.balancer.state,"review"); assert.equal(held.frontend,null);
  await pg.exec("reset role;update compute_vm_leases set expires_at=now()-interval '1 minute';update compute_vm_network_resources set state='removed' where kind='private_ipv4'");
  for(const kind of ["delete","migrate","clone","upgrade"]){
    assert.equal((await pg.query("select claim_vm_mutation(7,$1,$2,900) as state",[kind,randomUUID()])).rows[0].state,"network");
  }
  assert.doesNotMatch(JSON.stringify(audit),/PRIVATE|ssl_key|192\.168/);
  await pg.query("insert into compute_load_balancer_allowances(owner_id,region,max_balancers,approved_by,platform_funded) values($1,'us-east',1,'fixture',true)",[stranger]);
  const priorWrites=writes.length;
  assert.equal((await handleForOwner(req(order),stranger)).status,502);
  assert.equal((await handleForOwner(req(order),stranger)).status,409);
  assert.equal(writes.length,priorWrites+1);
  const review=(await (await handleForOwner(req(),stranger)).json()).data;
  assert.equal(review.allowances[0].available,0);assert.equal(review.items[0].state,"review");
  console.log("PASS explicit refusal refunds quota; timeout retains VM interlock and funded slot without repeating the write");
}
run().catch(e=>{console.error(e.message.slice(0,600),e.stack.split("\n").slice(-6).join("\n"));process.exitCode=1;}).finally(()=>pg.close());
