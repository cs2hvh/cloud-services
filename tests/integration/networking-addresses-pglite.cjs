// Run with @electric-sql/pglite on NODE_PATH. All data stays inside this process.
const { PGlite } = require("@electric-sql/pglite");
const { randomUUID } = require("node:crypto");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");

async function test() {
  const db = new PGlite();
  try {
    const owner = randomUUID(), other = randomUUID(), source = randomUUID(), target = randomUUID();
    const value = async (sql, args = []) => (await db.query(sql, args)).rows[0]?.v;
    await db.exec(`
      create role service_role bypassrls; create role anon; create role authenticated;
      create schema auth; create table auth.users(id uuid primary key);
      insert into auth.users values ('${owner}'),('${other}');
      create table public.servers(id bigint primary key, provider text, owner_id uuid, linode_id bigint,
        status text, name text, location text, billing_end timestamptz);
      insert into public.servers values
        (1,'linode','${owner}',41,'stopped','a','us-east',null),
        (2,'linode','${owner}',42,'stopped','b','us-east',null);
      create table public.user_profiles(id uuid primary key,roles text[],suspend boolean);
      create table public.linode_regions(id text primary key,status text,is_active boolean,capabilities jsonb);
      create table public.vm_mobility_operations(server_id bigint,state text);
    `);
    const sql = name => readFileSync("supabase/migrations/" + name + ".sql", "utf8");
    for (const f of ["20261222145900_compute_vm_mutation_locks","20261222152000_compute_vm_network_resources"]) await db.exec(sql(f));
    const added = ["20261224155500_network_address_products", "20261224161000_compute_load_balancers",
      "20261224162000_compute_network_admin"];
    for (const f of added) {
      const body = sql(f);
      await assert.rejects(db.exec(body.replace(/commit;\s*$/i,"select 1/0; commit;")),e=>e.code === "22012");
      await db.exec("rollback");
      await db.exec(body);
    }
    const key = randomUUID();
    await db.query(`insert into public.compute_vm_network_resources
      (id,owner_id,server_id,instance_id,region,kind,state,provider_ref,action)
      values ($1,$2,1,41,'us-east','public_ipv4','active','192.0.2.20','allocate')`,[key,owner]);
    const revision = async () => value("select updated_at::text v from compute_vm_network_resources where id=$1",[key]);
    const acquire = (vm,token,kind="network")=>value("select claim_vm_mutation($1,$2,$3,240) v",[vm,kind,token]);
    const begin = (rev,marker,who=owner,token=source) => value(
      "select begin_vm_address_move($1,$2,$3,$4,1,2,41,42,$5,$6) v", [who,key,rev,marker,token,target]);
    const finish = (marker,result)=>value("select finish_vm_address_move($1,$2,$3,$4) v",[owner,key,marker,result]);
    const stamp = await revision();
    await db.exec("set role authenticated");
    await assert.rejects(begin(stamp,randomUUID()),/permission denied/);
    await assert.rejects(finish(randomUUID(),"confirmed"),/permission denied/);
    await db.exec("reset role");
    await assert.rejects(begin(stamp,randomUUID()),/unverified/);
    await acquire(1,source); await acquire(2,target);
    await assert.rejects(begin(stamp,randomUUID(),other),/changed/);
    await assert.rejects(begin(stamp,randomUUID(),owner,randomUUID()),/unverified/);
    await assert.rejects(begin(stamp,randomUUID()),/unavailable/);
    await db.query("insert into compute_vm_network_allowances(server_id,owner_id,kind,included,approved_by) values (2,$1,'public_ipv4',true,'operator')",[owner]);
    await db.exec("update servers set location='us-west' where id=2");
    await assert.rejects(begin(stamp,randomUUID()),/unverified/);
    await db.exec("update servers set location='us-east' where id=2");
    const a = randomUUID();
    assert.equal(await begin(stamp,a),true);
    await assert.rejects(begin(stamp,randomUUID()),/changed/);
    await assert.rejects(finish(randomUUID(),"confirmed"),/no target/);
    assert.equal(await finish(a,"declined"),true);
    assert.equal(await value("select server_id::int v from compute_vm_network_resources where id=$1",[key]),1);
    await assert.rejects(begin(stamp,randomUUID()),/changed/);
    const b = randomUUID();
    assert.equal(await begin(await revision(),b),true);
    assert.equal(await finish(b,"confirmed"),true);
    await assert.rejects(finish(b,"confirmed"),/no move/);
    assert.equal(await value("select count(*)::int v from compute_vm_network_resources where id=$1 and server_id=2 and instance_id=42 and state='active'",[key]),1);
    await db.query("update compute_vm_network_resources set server_id=1,instance_id=41 where id=$1",[key]);
    const c = randomUUID();
    assert.equal(await begin(await revision(),c),true);
    assert.equal(await finish(c,"review"),true);
    await db.exec("update compute_vm_leases set expires_at=now()-interval '1 minute'");
    for(const cmd of ["delete","migrate","upgrade","clone"])for(const id of [1,2])assert.equal(await acquire(id,randomUUID(),cmd),"network");
    for(const name of added)await db.exec(sql(name));
    assert.equal(await value("select count(*)::int v from compute_vm_network_resources where state='review'"),2);
    console.log("PASS 3 migrations, rollback and replay, VM leases, owner/region/quota/revision guards and durable two-sided move interlocks.");
  } finally {await db.close();}
}
test().catch(error=>{console.error(error.message); process.exitCode=1;});
