// Run locally with @electric-sql/pglite available. No external connections.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { PGlite } = require("@electric-sql/pglite");
const folder = process.env.VM_MIGRATIONS_DIR || path.resolve(__dirname, "../../supabase/migrations");
const sql = name => fs.readFileSync(path.join(folder, name + ".sql"), "utf8");
const owner = "83024f1b-fb4d-4725-b385-f0ed0e440d50";
const other = "b471d79a-2ee6-4163-91a9-d7d422f9b33c";
const editor = "24e22d90-ec19-4023-b654-2c99e5e24704";

async function run() {
  const db = new PGlite();
  const value = async (query,args=[]) => (await db.query(query,args)).rows[0].v;
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create schema auth;
    create table auth.users(id uuid primary key);
    insert into auth.users values ('${owner}'),('${other}');
    create table public.servers(id bigint primary key, name text, provider text, linode_id bigint,
       owner_id uuid, location text, status text, billing_end timestamptz);
    insert into public.servers values(7,'web-a','linode',123,'${owner}','us-east','stopped',null);
    create table public.linode_regions(id text primary key,status text,is_active boolean,capabilities jsonb);
    insert into public.linode_regions values('us-east','ok',true,'["NodeBalancers"]');
    create table public.vm_mobility_operations(server_id bigint,state text);
  `);
  for (const name of ["20261222145900_compute_vm_mutation_locks","20261222152000_compute_vm_network_resources",
    "20261224155500_network_address_products","20261224161000_compute_load_balancers"]) await db.exec(sql(name));
  const admin = process.env.VM_NETWORK_ADMIN_SQL
    ? fs.readFileSync(process.env.VM_NETWORK_ADMIN_SQL, "utf8")
    : sql("20261224162000_compute_network_admin");
  await db.exec(admin);
  await db.exec(admin);
  const update = (kind,config,previous=null,active=true,funded=true,customer=owner,reason="approved request")=>value(
    "select public.admin_set_vm_network_allowance(7,$1,123,'us-east','web-a',$2,$3,$4,$5,$6,$7,$8) v",
    [customer,kind,previous && JSON.stringify(previous),JSON.stringify(config),active,funded,editor,reason]);
  const receiptCount = ()=>value("select count(*)::int v from public.compute_network_admin_events");
  const grant = kind=>value("select to_jsonb(a.*) v from public.compute_vm_network_allowances a where kind=$1",[kind]);
  const quota = (max,previous=null,funded=max>0,region="us-east")=>value(
    "select public.admin_set_load_balancer_quota($1,$2,$3,$4,$5,$6,'approved request') v",[owner,region,previous,max,funded,editor]);

  await db.exec("set role authenticated");
  await assert.rejects(update("upgrade",{}),/permission denied/);
  await assert.rejects(quota(1),/permission denied/);
  await assert.rejects(receiptCount(),/permission denied/);
  await db.exec("reset role");
  await assert.rejects(update("vpc",{},null,true,false));
  await assert.rejects(update("vpc",{},null,true,true,other));
  await assert.rejects(update("vpc",{firewall_id:-1,firewall_binding:owner}));
  await assert.rejects(update("firewall",{management:"10.0.0.0/8",port:22,recovery_verified:true}));
  await assert.rejects(update("ipv4_share",{failover_ready:false}));
  await assert.rejects(update("reserved_ipv4",{bypass:true}));
  await assert.rejects(update("ipv6_range",{prefix:48}));
  await assert.rejects(update("ipv6_range",{prefix:"64"}));
  await assert.rejects(update("upgrade",{},null,true,true,owner,"short"));
  assert.equal(await receiptCount(),0);
  assert.equal(await value("select count(*)::int v from public.compute_vm_network_allowances"),0);
  await db.exec("set role service_role");
  await update("vpc",{firewall_id:51,firewall_binding:other});
  await update("vlan",{group:owner});
  await update("firewall",{management:"192.0.2.5/32",port:22,recovery_verified:true});
  await update("private_ipv4",{});
  await update("public_ipv4",{});
  await update("reserved_ipv4",{});
  await update("ipv6_range",{prefix:64});
  await update("ipv6_range",{prefix:56},await grant("ipv6_range"));
  await update("ipv4_share",{failover_ready:true});
  assert.deepEqual((await grant("ipv6_range")).config,{prefix:56});
  assert.deepEqual((await grant("ipv4_share")).config,{failover_ready:true});
  await update("upgrade",{});
  await update("lb_node",{binding:editor,balancer:11,listener:43,port:8080});
  await assert.rejects(db.exec("delete from public.compute_network_admin_events"),/permission denied/);
  await db.exec("reset role");
  let snapshot = await grant("vpc");
  await assert.rejects(update("vpc",{}),/approval changed/);
  await assert.rejects(update("vpc",{}, {...snapshot,config:{}}),/approval changed/);
  await db.exec("insert into public.compute_vm_leases values(7,gen_random_uuid(),'network',now()+interval '1 minute')");
  await assert.rejects(update("vpc",{},snapshot),/dependencies/);
  await db.exec("delete from public.compute_vm_leases;insert into public.vm_mobility_operations values(7,'review')");
  await assert.rejects(update("vpc",{},snapshot),/dependencies/);
  await db.exec(`delete from public.vm_mobility_operations;
    insert into public.compute_vm_network_resources(server_id,owner_id,instance_id,region,kind,state,action,provider_ref)
    values (7,'${owner}',123,'us-east','vpc','active','create','222')`);
  // The VPC was created first. Replacing its VM's VPC policy is permitted
  // while there is no link. Revocation and all changes after attach are blocked.
  await assert.rejects(update("vpc",{},snapshot,false,false),/dependencies/);
  const replacement={firewall_id:53,firewall_binding:editor};
  await update("vpc",replacement,snapshot);
  snapshot=await grant("vpc");
  assert.deepEqual(snapshot.config,replacement);
  await db.exec(`insert into public.compute_vm_network_resources(server_id,owner_id,instance_id,region,kind,state,action,provider_ref)
    values(7,'${owner}',123,'us-east','vpc_link','active','attach','111')`);
  await assert.rejects(update("vpc",{firewall_id:55,firewall_binding:owner},snapshot),/dependencies/);
  await assert.rejects(update("vpc",{},snapshot,false,false),/dependencies/);
  await db.exec("update public.compute_vm_network_resources set state='review'");
  await assert.rejects(update("upgrade",{},await grant("upgrade")),/dependencies/);
  await db.exec("update public.compute_vm_network_resources set state='removed'");
  await update("vpc",{},snapshot,false,false);
  assert.equal((await grant("vpc")).included,false);
  assert.deepEqual((await grant("vpc")).config,snapshot.config);
  await assert.rejects(update("vpc",{},snapshot),/approval changed/);
  assert.equal(await receiptCount(),13);
  console.log("PASS service-only grants, ownership, funding, config validation, atomic audit, optimistic locking and interlocks");

  await assert.rejects(quota(1,null,false));
  await assert.rejects(quota(1,null,true,"missing"));
  await quota(1);
  const saved=await value("select updated_at::text v from public.compute_load_balancer_allowances");
  await assert.rejects(quota(2),/quota changed/);
  const current=await grant("lb_node");
  const override={binding:owner,balancer:12,listener:83,port:443};
  await assert.rejects(update("lb_node",override,current,true,true,other),/VM changed/);
  await db.query("update public.compute_vm_network_allowances set owner_id=$1 where kind='lb_node'",[other]);
  await assert.rejects(update("lb_node",override,current),/approval changed/);
  await db.query("update public.compute_vm_network_allowances set owner_id=$1 where kind='lb_node'",[owner]);
  await db.query("insert into public.compute_load_balancers(owner_id,region,label,state,provider_id,client_conn_throttle) values($1,'us-east','protected','active',12,0)",[owner]);
  await assert.rejects(update("lb_node",override,current),/managed backend/);
  await db.query("insert into public.compute_vm_network_resources(server_id,owner_id,instance_id,region,kind,state,action,provider_ref,meta) values(7,$1,123,'us-east','lb_node','active','backend.add','12',jsonb_build_object('managed_lb_id',gen_random_uuid()))",[owner]);
  await assert.rejects(update("lb_node",{...override,balancer:13},current),/dependencies/);
  await assert.rejects(update("lb_node",{},current,false,false),/dependencies/);
  await db.exec("update public.compute_vm_network_resources set state='removed' where kind='lb_node';update public.compute_load_balancers set state='deleted'");
  console.log("PASS VPC owner grant replacement, attached VPC refusal and managed LB backend / owner isolation");
  await db.query("insert into public.compute_load_balancers(owner_id,region,label,state,pending_action,client_conn_throttle) values($1,'us-east','web','pending','create',0)",[owner]);
  await assert.rejects(quota(0,saved),/reserved usage/);
  await db.exec("update public.compute_load_balancers set state='review' where state='pending'");
  await assert.rejects(quota(0,saved),/reserved usage/);
  await db.exec("update public.compute_load_balancers set state='failed', pending_action=null");
  await quota(0,saved);
  await assert.rejects(quota(2,saved),/quota changed/);
  assert.equal(await value("select platform_funded v from public.compute_load_balancer_allowances"),false);
  assert.equal(await receiptCount(),15);
  console.log("PASS regional limits, last-write checks, pending and review capacity and audited shutdown");
  await db.close();
}
run().catch(e=>{console.error(e.message,e.stack?.split("\n").slice(0,3));process.exitCode=1});
