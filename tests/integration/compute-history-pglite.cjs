// Offline disposable fixture. Run from repo root with @electric-sql/pglite on NODE_PATH.
const { PGlite } = require("@electric-sql/pglite");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");

async function main() {
  const db = new PGlite();
  try {
    await db.exec(`
    create schema billing;
    create role anon; create role authenticated; create role service_role;
    create table public.servers(id bigint primary key,linode_id bigint,provider text default 'linode', owner_id uuid, billing_service_id uuid, status text, billing_end timestamptz, plan_slug text,hourly_cost numeric, details jsonb,ip inet,location text,cpu_cores int,memory_mb int,disk_gb int,monthly_cost numeric,tier text);
    create table billing.service_meters(id uuid default gen_random_uuid(), service_id uuid, service_type text, user_id uuid, plan_key text, units numeric default 1, status text default 'active', started_at timestamptz default now(), ended_at timestamptz);
    insert into public.servers(id,linode_id,owner_id,billing_service_id,status,plan_slug,hourly_cost) values(1,123,'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000002','running','linode:basic',0.03);
    insert into billing.service_meters(service_id,service_type,user_id,plan_key) select billing_service_id,'compute',owner_id,'basic' from public.servers;
    `);
    const migration=readFileSync('supabase/migrations/20261222150001_compute_meter_intervals.sql','utf8');
    await db.exec(migration);
    await db.exec(migration);
    const read=async()=> (await db.query('select * from billing.compute_meter_intervals order by id')).rows;
    assert.equal((await read()).length,1);
    await db.exec("update public.servers set status='stopped';");
    await db.exec("update public.servers set hourly_cost=0.04, plan_slug='linode:advanced';");
    await db.exec("update billing.service_meters set units=2;");
    await db.exec("update public.servers set status='destroyed',billing_end=now();");
    await db.exec("update billing.service_meters set status='closed',ended_at=now();");
    await db.exec("delete from public.servers;");
    const rows=await read();
    assert.deepEqual(rows.map(x=>x.resource_status),['running','stopped','stopped','stopped','destroyed']);
    assert.equal(+rows[1].hourly_cost,0.03);assert.equal(+rows[2].hourly_cost,0.04);
    assert.equal(rows[2].plan_key,'advanced');assert.equal(+rows[3].units,2);
    assert(rows.every(x=>x.valid_to));
    await assert.rejects(db.query("select * from billing.compute_hour_intervals(date_trunc('hour',now())-interval '1 hour')"),/does not cover/);
    await assert.rejects(db.query("select * from billing.compute_hour_intervals(date_trunc('hour',now()))"),/completed hour/);
    await db.exec("update billing.compute_history_start set captured_at=now()-interval '5 hours'; update billing.compute_meter_intervals set valid_from=date_trunc('hour',now())-interval '2 hours',valid_to=date_trunc('hour',now())-interval '1 hour' where id=1;");
    const past=await db.query("select * from billing.compute_hour_intervals(date_trunc('hour',now())-interval '2 hours')");
    assert.equal(past.rows.length,1);assert.equal(+past.rows[0].hourly_cost,0.03);
    console.log('PASS history install x2, status, rate, units, deletion, replay, cutover, current hour');
    const recovery=readFileSync('supabase/migrations/20261222150002_compute_recovery_intents.sql','utf8');
    await db.exec(recovery); await db.exec(recovery);
    const pending=async()=> (await db.query('select * from billing.compute_recovery_intents')).rows;
    await db.exec(`insert into public.servers(id,linode_id,owner_id,billing_service_id,status,plan_slug,hourly_cost,details)
    values(8,123,'00000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000002','provisioning','linode:basic',0.03,
    '{"provisioning":{"stage":"allocating","started_at":"2026-01-01T01:02:00Z"}}');`);
    assert.equal((await pending())[0].kind,'allocating');
    await db.exec("update public.servers set status='running';");
    assert.equal((await pending()).length,0);
    await db.exec(`update public.servers set status='provisioning',
    details='{"provisioning":{"stage":"resizing","started_at":"2026-01-01T01:12:00Z","resize":{"type":"advanced","hourly":0.1}}}';
    update public.servers set details='{"provisioning":{"resize":{"hourly":0.002}}}';`);
    assert.equal((await pending())[0].resize.hourly,0.1);
    assert.equal((await pending())[0].expected_type,'advanced');
    await db.exec(`update public.servers set status='running';
    update public.servers set status='provisioning',details='{"provisioning":{"stage":"restoring","started_at":"2026-01-01T01:15:00Z","backup_id":456}}';`);
    assert.equal((await pending())[0].backup_id,'456');
    await db.exec("delete from public.servers;");
    assert.equal((await pending()).length,0);
    console.log("PASS recovery install x2, activation, resize quote isolation, restore, deletion");
    // Exercise the repository's actual unique-hour claim body. Wallet and price
    // lookups are reduced to deterministic fixtures inside this memory-only DB.
    await db.exec(`
      create table billing.service_pricing(id uuid,rate_model text,amount numeric,unit text,floor_usd_per_hour numeric);
      insert into billing.service_pricing values(gen_random_uuid(),'markup',1,'hour',0);
      create function billing.current_price(text,text,timestamptz) returns billing.service_pricing
        language sql as 'select * from billing.service_pricing limit 1';
      create function billing.resolve_hourly_rate(text,numeric,text,numeric,numeric,numeric) returns numeric
        language sql as 'select $5';
      create function billing.best_discount(uuid,text,text,timestamptz) returns table(grant_id uuid)
        language sql as 'select null::uuid';
      create table billing.user_credits(user_id uuid,credit_balance numeric);
      insert into billing.user_credits values ('00000000-0000-0000-0000-000000000001',1);
      create function billing.deduct_user_credit_atomic(uuid,numeric) returns void language sql as
        'update billing.user_credits set credit_balance=credit_balance-$2 where user_id=$1';
      create table billing.service_charges (
        service_type text, service_id uuid, period_start timestamptz, user_id uuid, amount_usd numeric,
        pricing_id uuid, hourly_rate numeric, quantity numeric, upstream_cost numeric, gross_usd numeric,
        discount_usd numeric, discount_id uuid, balance_after numeric,
        unique (service_type, service_id, period_start)
      );
    `);
    const chargeSource = readFileSync("supabase/migrations/20260903160000_billing_sweep_records_arrears.sql","utf8");
    const functionBody = chargeSource.match(/create or replace function billing\.charge_service_hour\([\s\S]*?\$function\$;/i);
    assert.ok(functionBody, "charge function must be read from the migration");
    await db.exec(functionBody[0]);
    const charge = async () => (await db.query(`
      select billing.charge_service_hour('compute',service_id,user_id,date_trunc('hour',now())-interval '2 hours',plan_key,hourly_cost,null,units) as result
      from billing.compute_hour_intervals(date_trunc('hour',now())-interval '2 hours')`)).rows[0].result;
    assert.equal(await charge(), "charged");
    assert.equal(await charge(), "already-charged");
    assert.equal(+(await db.query("select credit_balance from billing.user_credits")).rows[0].credit_balance,0.97);
    console.log("PASS duplicate historical service hour did not move the balance twice");
  } finally {
    await db.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
