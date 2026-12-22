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
  const lease = async (kind, key) => val("select public.claim_vm_mutation(1,$1,$2,7200) v", [kind, key]);
  const begin = p => val("select to_jsonb(public.begin_vm_mobility($1::jsonb)) v", [JSON.stringify(p)]);
  const save = (id, state, result = {}) => val("select to_jsonb(public.record_vm_mobility($1,$2,$3::jsonb)) v",
    [id, state, JSON.stringify(result)]);
  const balance = () => val("select credit_balance::float v from billing.user_credits");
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
    await db.exec(sql("20261222145900_compute_vm_mutation_locks"));
    await db.exec(sql("20261222150001_compute_meter_intervals"));
    await db.exec(sql("20261222151001_compute_mobility"));
    const source = {
      owner_id: owner, server_id: 1, provider_id: 45, action: "clone", source_type: "a", source_region: "us-east",
      source_rate: 0.01, source_ip: "192.0.2.1", confirm_name: "web", requested_label: "new-server",
      target_label: "vm-123", layout: ["ext4:9000"], lease_token: randomUUID(), request_id: randomUUID(),
      target: { region: "us-east", regionLabel: "East", type: "a", hourlyUSD: 0.02, vcpus: 2, memoryMB: 2048,
        diskGB: 25, planClass: "standard" },
    };
    assert.equal(await lease("clone", source.lease_token), "acquired");
    await assert.rejects(begin({ ...source, owner_id: randomUUID() }), /source changed/);
    assert.equal(await balance(), 1);
    const clone = await begin(source);
    assert.equal(await balance(), 0.98);
    await assert.rejects(begin(source));
    assert.equal(await balance(), 0.98);
    await save(clone.id, "observing", { provider_id: 46 });
    const result = { provider_id: 46, label: "vm-123", status: "stopped", type: "a", region: "us-east", ip: "192.0.2.2" };
    await assert.rejects(save(clone.id, "completed", { ...result, provider_id: 45 }));
    await assert.rejects(save(clone.id, "completed", { ...result, ip: "192.0.2.1/32" }), /unconfirmed target/);
    assert.equal(await balance(), 0.98);
    await save(clone.id, "completed", result);
    await save(clone.id, "completed", result);
    assert.equal(await val("select count(*)::integer v from billing.service_meters"), 2);
    assert.equal(await val("select count(*)::integer v from public.servers"), 2);
    assert.equal(await balance(), 1);
    const failed = { ...source, lease_token: randomUUID(), request_id: randomUUID(), target_label: "vm-other" };
    assert.equal(await lease("clone", failed.lease_token), "acquired");
    const rejected = await begin(failed);
    await save(rejected.id, "review");
    assert.equal(await balance(), 1);
    await db.exec("delete from public.compute_vm_leases");
    assert.equal(await lease("delete", randomUUID()), "busy");
    await save(rejected.id, "failed");
    assert.equal(await balance(), 1);
    for (const action of ["migrate","upgrade"]) {
      const migrate = action === "migrate";
      const params = { ...source, action, source_region: migrate ? "us-east" : "us-west",
        source_ip: migrate ? "192.0.2.1" : "192.0.2.3", source_rate: migrate ? 0.01 : 0.03,
        requested_label: null, target_label: null, lease_token: randomUUID(), request_id: randomUUID(),
        target: { ...source.target, region: "us-west", hourlyUSD: 0.03, type: migrate ? "a" : "b" } };
      assert.equal(await lease(action, params.lease_token), "acquired");
      const op = await begin(params);
      await save(op.id, "completed", { provider_id: 45, type: params.target.type, region: "us-west",
        ip: "192.0.2.3", status: "stopped" });
      assert.equal(await val("select hourly_cost::float v from servers where id=1"),0.03);
      assert.equal(await val("select plan_slug v from servers where id=1"),"linode:"+params.target.type);
      assert.equal(await val("select plan_key v from billing.compute_meter_intervals join servers on billing_service_id=service_id where servers.id=1 and valid_to is null"),params.target.type);
    }
    console.log("PASS: ownership, lock, replay, clone hold and meter, review, failure, migration, upgrade and history.");
    await require("./compute-mobility-workflow.cjs")(db, owner);
  } finally { await db.close(); }
}
main().catch(e => { console.error(e.message, e.where); process.exitCode = 1; });
