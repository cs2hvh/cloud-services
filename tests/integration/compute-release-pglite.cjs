// Local-only integration test. Run from the repository root using node with
// @electric-sql/pglite available on NODE_PATH. Never connects to an external DB.
const { PGlite } = require("@electric-sql/pglite");
const { readFileSync } = require("node:fs");
const { randomUUID } = require("node:crypto");
const assert = require("node:assert/strict");
const sql = name => readFileSync("supabase/migrations/" + name + ".sql", "utf8");
async function main() {
  const db = new PGlite();
  const val = async (query, args = []) => (await db.query(query, args)).rows[0]?.v;
  const owner = randomUUID();
  try {
    await db.exec(`
      create role service_role;
      create role anon;
      create role authenticated;
      create schema billing;
      create table public.servers (
        id bigserial primary key, owner_id uuid, owner_email text, name text, os text,
        provider text, linode_id bigint unique, ip inet, status text, location text,
        cpu_cores int, memory_mb int, disk_gb int, tier text, plan_slug text, details jsonb,
        hourly_cost numeric(10,4), monthly_cost numeric(10,4), billing_start timestamptz,
        billing_service_id uuid default gen_random_uuid(), billing_end timestamptz
      );
      create table billing.user_credits (user_id uuid primary key, credit_balance numeric);
      create table billing.active_compute(service_id uuid primary key, user_id uuid, hourly_rate numeric,
        last_billed_at timestamptz, status text);
      create table billing.service_meters(id uuid primary key default gen_random_uuid(),
        service_id uuid unique, user_id uuid, service_type text, status text, plan_key text,
        units numeric default 1, started_at timestamptz default now(), updated_at timestamptz, ended_at timestamptz);
      insert into billing.user_credits values ('${owner}',1);
      insert into public.servers(owner_id,name,provider,linode_id,ip,status,location,plan_slug,hourly_cost,details)
        values('${owner}','web','linode',45,'192.0.2.1','stopped','us-east','linode:a',0.01,'{}');
      insert into billing.service_meters(service_id,user_id,service_type,status,plan_key)
        select billing_service_id,owner_id,'compute','active','a' from public.servers;
      insert into billing.active_compute select billing_service_id,owner_id,hourly_cost,now(),'active' from public.servers;
    `);
    await db.exec(sql("20260314_atomic_billing_functions"));
    const member = randomUUID();
    await db.exec(`
      create schema auth;
      create table auth.users(id uuid primary key, email_confirmed_at timestamptz);
      insert into auth.users values ('${owner}',now()),('${member}',now());
      create table public.notifications (id uuid primary key default gen_random_uuid(),user_id uuid,
        type text, title text, message text, service_type text, action text, metadata jsonb);
    `);
    for (const file of [
      "20261222142000_compute_customer_deletion_protection",
      "20261222145900_compute_vm_mutation_locks",
      "20261222145910_compute_vm_access_and_alerts",
      "20261222150001_compute_meter_intervals",
      "20261222150002_compute_recovery_intents",
      "20261222151001_compute_mobility",
      "20261222152000_compute_vm_network_resources",
      "20261222153000_compute_volume_allowances",
      "20261222160000_compute_provision_holds",
    ]) {
      await db.exec(sql(file));
      console.log("Applied",file);
    }
    const asRole = (role, user=owner) => val("select public.set_vm_member(1,$1,$2,$3) v",[user,member,role]);
    const count = table => val("select count(*)::int v from public."+table);
    assert.equal(await asRole("operator",member),false);
    assert.equal(await asRole("viewer"),true);
    assert.equal(await asRole("operator"),true);
    assert.equal(await count("vm_members"),1);
    assert.equal(await asRole("remove"),true);
    assert.equal(await count("vm_members"),0);
    assert.equal(await asRole("viewer"),true);
    await db.query("insert into public.vm_alert_rules(server_id,owner_id,cpu_percent) values(1,$1,85)",[owner]);
    const notify = () => val("select public.emit_vm_alert(1,$1,'cpu:1','High CPU','Test') v",[owner]);
    assert.equal(await notify(),true);
    assert.equal(await notify(),false);
    assert.equal(await count("notifications"),1);
    assert.equal(await count("vm_alert_receipts"),1);
    const claim=(kind,key=randomUUID())=>val("select public.claim_vm_mutation(1,$1,$2,60) v",[kind,key]);
    const release=key=>db.query("select public.release_vm_mutation(1,$1)",[key]);
    const first=randomUUID(), next=randomUUID();
    assert.equal(await claim('power',first),'acquired');
    assert.equal(await claim('clone'),'busy');
    await db.exec("update public.compute_vm_leases set expires_at=now()-interval '1 minute'");
    assert.equal(await claim('power',next),'acquired');
    await release(first);
    assert.equal(await claim('delete'),'busy');
    await release(next);
    assert.equal(await count("compute_vm_leases"),0);
    await db.exec("update public.servers set customer_delete_started_at=now() where id=1");
    assert.equal(await claim("power"),"busy");
    assert.equal(await claim("delete",next),"acquired");
    await release(next);
    await db.exec("update public.servers set customer_delete_started_at=null where id=1");
    await db.query(`insert into public.compute_vm_network_resources(server_id,owner_id,instance_id,region,kind,state,action)
      values(1,$1,45,'us-east','firewall','pending','create')`,[owner]);
    for (const kind of ['clone','migrate','upgrade','delete']) assert.equal(await claim(kind),'network');
    await db.exec("update public.compute_vm_network_resources set state='removed'");
    await db.query("insert into public.compute_volume_allowances(owner_id,region,platform_funded,max_volumes,max_gb) values($1,'us-east',true,1,100)",[owner]);
    await db.query("insert into public.compute_volumes(owner_id,region,label,size_gb,server_id,state) values($1,'us-east','test',20,1,'creating')",[owner]);
    assert.equal(await claim('delete'),'volume');
    await db.exec("update public.compute_volumes set server_id=null,state='failed'");
    assert.equal(await claim('migrate'),'acquired');
    assert.equal(await val("select has_table_privilege('authenticated','public.vm_members','SELECT') v"),false);
    assert.equal(await val("select has_function_privilege('anon','public.claim_vm_mutation(bigint,text,uuid,integer)','EXECUTE') v"),false);
    await db.query("update public.servers set owner_id=$1 where id=1",[member]);
    assert.equal(await count('vm_alert_rules'),0);
    assert.equal(await count('vm_members'),0);
    assert.equal(await notify(),false);
    console.log('PASS team revocation, alert deduplication, lease fencing, resource interlocks and owner change');
  } finally {await db.close();}
}
main().catch(e=>{console.error(e.message, e.detail, e.where); process.exitCode=1;});
