// Local-only integration test. Run from the repository root using node with
// @electric-sql/pglite and TypeScript on NODE_PATH. Never connects to an external DB.
const { PGlite } = require("@electric-sql/pglite");
const { readFileSync } = require("node:fs");
const { randomUUID } = require("node:crypto");
const ts = require("typescript");
const assert = require("node:assert/strict");
const sql = name => readFileSync("supabase/migrations/" + name + ".sql", "utf8");
async function main() {
  let db = new PGlite();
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
    const migrations = [
      "20261222142000_compute_customer_deletion_protection",
      "20261222145900_compute_vm_mutation_locks",
      "20261222145910_compute_vm_access_and_alerts",
      "20261222150001_compute_meter_intervals",
      "20261222150002_compute_recovery_intents",
      "20261222151001_compute_mobility",
      "20261222152000_compute_vm_network_resources",
      "20261222153000_compute_volume_allowances",
      "20261222160000_compute_provision_holds",
    ];
    const schema = () => val(`select md5(string_agg(item,'|' order by item)) v from (
      select (table_schema,table_name,column_name,data_type,is_nullable)::text item
        from information_schema.columns where table_schema in ('public','billing')
      union all select pg_get_functiondef(p.oid) from pg_proc p join pg_namespace n on n.oid=p.pronamespace
        where n.nspname in ('public','billing') and p.prokind='f'
      union all select pg_get_triggerdef(oid) from pg_trigger where not tgisinternal
      union all select indexdef from pg_indexes where schemaname in ('public','billing')
      union all select (conname,pg_get_constraintdef(oid))::text from pg_constraint
        where connamespace in ('public'::regnamespace, 'billing'::regnamespace)
    ) all_objects`);
    async function snapshot() {
      const tables = (await db.query(`select schemaname as s, tablename as t from pg_tables
        where schemaname in ('public','billing') order by 1,2`)).rows;
      const result = {};
      for (const {s,t} of tables) {
        assert.match(s+t,/^[a-z_]+$/);
        result[s+"."+t] = await val(`select jsonb_agg(to_jsonb(x) order by to_jsonb(x)::text) v from ${s}.${t} x`);
      }
      return result;
    }
    async function restore(backup) {
      await db.close();
      db = new PGlite({loadDataDir: backup});
      await db.waitReady;
    }
    const originalSchema = await schema();
    const originalData = await snapshot();
    const originalBackup = await db.dumpDataDir("none");
    for (const name of migrations) {
      const src = sql(name);
      assert.match(src,/^begin;/im,name);
      assert.match(src,/commit;\s*$/i,name);
      const before = await schema();
      const records = await snapshot();
      const interrupted = src.replace(/commit;\s*$/i,"select 1 / 0; commit;");
      await assert.rejects(db.exec(interrupted), e => e.code === "22012");
      await db.exec("rollback;");
      assert.equal(await schema(), before, "partial schema after interruption: "+name);
      assert.deepEqual(await snapshot(), records, "changed data after interruption: "+name);
      await db.exec(src);
      console.log("PASS failed transaction, rollback and application",name);
    }
    const installed = await schema();
    const captured = await snapshot();
    assert.notEqual(installed, originalSchema);
    for (const name of migrations) await db.exec(sql(name));
    assert.equal(await schema(), installed);
    assert.deepEqual(await snapshot(), captured);
    console.log("PASS nine migrations replayed without schema changes or rebasing existing meter history");
    await restore(originalBackup);
    assert.equal(await schema(), originalSchema);
    assert.deepEqual(await snapshot(), originalData);
    for (const name of migrations) await db.exec(sql(name));
    assert.equal(await schema(), installed);
    console.log("PASS original backup restored on new instance and all nine reapplied");
    const lease = async (kind, key) => val("select public.claim_vm_mutation(1,$1,$2,7200) v", [kind, key]);
    const begin = p => val("select to_jsonb(public.begin_vm_mobility($1::jsonb)) v", [JSON.stringify(p)]);
    const save = (id, state, result = {}) => val("select to_jsonb(public.record_vm_mobility($1,$2,$3::jsonb)) v",
      [id, state, JSON.stringify(result)]);
    const balance = () => val("select credit_balance::float v from billing.user_credits where user_id=$1",[owner]);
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
    // Simulate interruption of the request immediately before and after commit.
    await db.exec("begin;");
    await begin(source);
    assert.equal(await balance(),0.98);
    await db.exec("rollback;");
    assert.equal(await balance(),1);
    assert.equal(await val("select count(*)::int v from vm_mobility_operations"),0);
    const clone = await begin(source);
    const openHold = await db.dumpDataDir("none");
    await restore(openHold);
    assert.equal(await val("select held::float v from vm_mobility_operations where id=$1",[clone.id]),0.02);
    assert.equal(await balance(), 0.98);
    await assert.rejects(begin(source));
    assert.equal(await balance(), 0.98);
    await save(clone.id, "observing", { provider_id: 46 });
    const result = { provider_id: 46, label: "vm-123", status: "stopped", type: "a", region: "us-east", ip: "192.0.2.2" };
    await assert.rejects(save(clone.id, "completed", { ...result, provider_id: 45 }));
    await assert.rejects(save(clone.id, "completed", { ...result, ip: "192.0.2.1/32" }), /unconfirmed target/);
    assert.equal(await balance(), 0.98);
    // Charge, meter and refund must survive a rollback without half a clone.
    await db.exec("begin;");
    await save(clone.id, "completed", result);
    assert.equal(await balance(),1);
    await db.exec("rollback;");
    assert.equal(await balance(),0.98);
    assert.equal(await val("select count(*)::int v from servers"),1);
    assert.equal(await val("select count(*)::int v from billing.service_meters"),1);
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
    await save(rejected.id, "failed");
    assert.equal(await balance(), 1);

    const paid = await snapshot();
    for (const name of migrations) await db.exec(sql(name));
    assert.deepEqual(await snapshot(),paid);
    console.log("PASS outstanding clone hold through restart, submit/finalize rollback, duplicate completion/refund, reapply after writes");

    // Use the real reservation helpers and recovery reader, backed only by this
    // disposable database and a synthetic read-only provider observation.
    const load = (file, bindings) => {
      const { outputText, diagnostics } = ts.transpileModule(readFileSync(file,"utf8"), {
        reportDiagnostics: true,
        compilerOptions: { module:ts.ModuleKind.CommonJS, target:ts.ScriptTarget.ES2022 },
      });
      assert.equal(diagnostics.length,0);
      const out = {};
      const requireFixture = path => {
        assert.ok(path in bindings, "Unexpected import: "+path);
        return bindings[path];
      };
      new Function("require","exports","console",outputText)(requireFixture,out,{error(){},warn(){},log(){}});
      return out;
    };
    const allocationQuery = (q,args=[]) => db.query(q,args);
    const rate = 0.031;
    let meterOffline = false;
    let releaseLost = false;
    let refundCalls = 0;
    const Billing = {
      deduct: (user,amount) => val("select public.billing_deduct($1,$2)::float v",[user,amount]),
      topup: async (user,amount) => {
        refundCalls++;
        const result = await val("select public.billing_topup($1,$2)::float v",[user,amount]);
        if (releaseLost) throw Error("Simulated lost acknowledgment after successful topup");
        return result;
      },
    };
    const flow = load("config/billing-flow.ts",{
      "@/lib/supabase/queries/billing":{Billing},
      "@/lib/billing/service-label":{serviceLabel:()=>"compute"},
      "@/lib/billing/meters":{openMeter: async input => {
        if (meterOffline) throw Error("meter offline");
        await allocationQuery(`insert into billing.service_meters(service_id,user_id,service_type,status,plan_key)
          values($1,$2,$3,'active',$4)`, [input.serviceId,input.userId,input.serviceType,input.planKey]);
      }},
    });
    const reserve = async () => {
      const held = await flow.reserveProvision({ userId:owner, initialCost:0, hourlyRate:rate });
      assert(held.ok);
      assert.equal(await balance(),1-rate);
      return held.reservation;
    };
    const failedReservation = await reserve();
    const deploy = (reservation,serviceId) => flow.settleProvision({
      reservation, initialCost:0, hourlyRate:rate, serviceId, serviceType:"compute",
      planKey:"a", requireMeter:true,
      addActive: () => allocationQuery(`insert into billing.active_compute(service_id,user_id,hourly_rate,last_billed_at,status)
        values ($1,$2,$3,now(),'active')`, [serviceId,owner,rate]),
    });
    meterOffline=true;
    await db.exec("begin;");
    await assert.rejects(deploy(failedReservation,randomUUID()),/meter offline/);
    assert.equal(refundCalls,0);
    await db.exec("rollback;");
    await flow.releaseProvision(failedReservation);
    assert.equal(refundCalls,1);
    assert.equal(await balance(),1);
    meterOffline=false;

    const hold = await reserve();
    const started = "2026-12-15T00:00:00Z";
    const vm = (await allocationQuery(`insert into public.servers
      (owner_id,name,provider,linode_id,ip,status,location,plan_slug,hourly_cost,details)
      values ($1,'interrupted','linode',92,'192.0.2.22','provisioning','us-east','linode:a',$2,$3)
      returning id::int,billing_service_id`,[owner,rate,{provisioning:{stage:"allocating",started_at:started}}])).rows[0];
    await db.exec("update billing.compute_recovery_intents set captured_at=now()-interval '2 hours';");
    await restore(await db.dumpDataDir("none"));
    assert.equal(await balance(),1-rate);
    const leaseApi = {
      acquireVmMutation: async (id,kind,ttl) => {
        const token=randomUUID();
        assert.equal(await val("select public.claim_vm_mutation($1,$2,$3,$4) v",[id,kind,token,ttl]),"acquired");
        return { release: () => allocationQuery("select public.release_vm_mutation($1,$2)",[id,token]) };
      },
      VmLockError: class extends Error {},
    };
    const providerReads = [];
    const {recoverComputeOperations} = load("lib/billing/compute-recovery.ts",{
      "@/lib/services/compute/mutation-lock":leaseApi,
      "@/lib/services/linode/client":{LinodeClient:{request:async(method,path)=>{
        providerReads.push([method,path]);
        return {id:92, tags:["panel","owner:"+owner], type:"a", region:"us-east",
          status:"running", ipv4:["192.0.2.22"]};
      }}},
      "./credits":{BillingCredits:{}},
    });
    const adapter = {
      schema: schema => ({from: table => adapter.from(table,schema)}),
      from(table,schema="public") {
        const target = schema+"."+table;
        assert(["public.servers","billing.compute_recovery_intents","billing.service_meters"].includes(target));
        const filters=[], args=[];
        const bind = x => "$"+args.push(x);
        let one=false, patch;
        const column = key => {
          if (key === "details->provisioning->>started_at") return "details->'provisioning'->>'started_at'";
          assert.match(key,/^[a-z_]+$/);
          return key;
        };
        const chain = {
          select(){return this;}, order(){return this;}, limit(){return this;},
          is(k,v){assert.equal(v,null);filters.push(column(k)+" is null");return this;},
          eq(k,v){filters.push(column(k)+"="+bind(v));return this;},
          lt(k,v){filters.push(column(k)+"<"+bind(v));return this;},
          update(value){patch=value;return this;},
          maybeSingle(){one=true;return this;},
          then(resolve,reject){
            let text="select * from "+target;
            if(patch) text="update "+target+" set "+Object.entries(patch)
              .map(([k,v])=>column(k)+"="+bind(v)).join(",");
            text+=" where "+filters.join(" and ")+(patch?" returning *":"");
            allocationQuery(text,args).then(({rows})=>{
              const data=JSON.parse(JSON.stringify(rows,(_,v)=>typeof v==="bigint"?Number(v):v));
              resolve({data:one?data[0]??null:data});
            },reject);
          },
        };
        return chain;
      },
    };
    const recover = () => recoverComputeOperations(adapter,Date.now()+60000);
    assert.equal((await recover()).review,1);
    assert.equal(providerReads.length,0);
    assert.equal(await balance(),1-rate);
    // An isolated operator-approved continuation supplies the saved reservation.
    // Automatic recovery never replays an ambiguous refund or create.
    releaseLost=true;
    await deploy(hold,vm.billing_service_id);
    assert.equal(await balance(),1);
    assert.equal(refundCalls,2);
    await restore(await db.dumpDataDir("none"));
    const recovered=await recover();
    assert.equal(recovered.repaired,1);
    assert.equal(recovered.holdsToVerify,1);
    assert.equal(await val("select status v from servers where id=$1",[vm.id]),"running");
    assert.equal(await val("select count(*)::int v from billing.compute_recovery_intents"),0);
    assert.equal((await recover()).repaired,0);
    assert.deepEqual(providerReads,[["GET","/linode/instances/92"]]);
    assert.equal(refundCalls,2);
    assert.equal(await balance(),1);
    console.log("PASS failed meter compensation, interrupted provisioning review, lost hold acknowledgment and metered restart without second credit");

    // The hold journal and wallet must commit together even when a reply
    // is lost, a retry crosses a process restart, or one wallet is offline.
    const take = (id,key,user=owner,amount=0.07) =>
      val("select public.begin_compute_hold($1,$2,$3,'release-fixture',$4) v",[id,user,key,amount]);
    const finish = (id,state,user=owner) =>
      val("select public.finish_compute_hold($1,$2,$3) v",[id,user,state]);
    const recoverHolds = () => val("select public.recover_compute_holds() v");
    // Exercise the scheduler's actual HTTP result contract with the real SQL
    // function and no other external work. Authentication and lock transport
    // have independent coverage in compute-release-cron and API tests.
    const operations = load("app/api/internal/linode/operations/route.ts",{
      "node:crypto":require("node:crypto"),
      "@/lib/api/internal-cron-auth":{authorizeInternalCron:()=>true},
      "@/lib/redis": {redis:{set:async()=>"OK",eval:async()=>1}},
      "@/lib/supabase/server": {createWorkerClient:async()=>({
        rpc:async name=>{
          assert.equal(name,"recover_compute_holds");
          return {data:await recoverHolds(),error:null};
        }
      })},
      "@/lib/services/compute/alerts": {checkVmAlerts:async()=>({failed:0})},
      "@/lib/services/compute/providers/linode/mobility": {reconcileMobility:async()=>({review:0,failed:0})},
      "@/lib/services/compute/providers/linode/storage-reconcile": {reconcileStorageVolumes:async()=>({review:0,errors:0})},
    });
    async function tick(expected,recovered,failed=false) {
      const response=await operations.POST(new Request("https://invalid.example/api/internal/linode/operations",{method:"POST"}));
      assert.equal(response.status,expected);
      assert.deepEqual((await response.json()).holds,{recovered,failed});
    }
    const first = randomUUID();
    // Rejecting the journal insert after the debit must abort both steps.
    await assert.rejects(val("select public.begin_compute_hold($1,$2,repeat('f',64),null,0.07) v",
      [first,owner]));
    assert.equal(await balance(),1);
    assert.equal(await take(first,"a".repeat(64),owner,2),"insufficient");
    assert.equal(await val("select count(*)::int v from compute_provision_holds"),0);
    assert.equal(await balance(),1);
    await db.exec("begin;");
    assert.equal(await take(first,"a".repeat(64)),"held");
    assert.equal(await balance(),0.93);
    await db.exec("rollback;");
    assert.equal(await balance(),1);
    assert.equal(await take(first,"a".repeat(64)),"held");
    assert.equal(await take(randomUUID(),"a".repeat(64)),"duplicate");
    assert.equal(await take(first,"b".repeat(64)),"duplicate");
    await assert.rejects(finish(first,"completed",member),/hold not found/);
    assert.equal(await balance(),0.93);
    await db.exec("begin;");
    assert.equal(await finish(first,"completed"),true);
    await db.exec("rollback;");
    assert.equal(await balance(),0.93);
    assert.equal(await finish(first,"completed"),true);
    await restore(await db.dumpDataDir("none"));
    assert.equal(await finish(first,"completed"),true);
    assert.equal(await finish(first,"review"),false);
    assert.equal(await take(randomUUID(),"a".repeat(64)),"duplicate");
    assert.equal(await balance(),1);

    const retry = randomUUID();
    assert.equal(await take(retry,"b".repeat(64)),"held");
    assert.equal(await finish(retry,"failed"),true);
    assert.equal(await finish(retry,"failed"),true);
    assert.equal(await balance(),1);
    const stale = randomUUID(), missing = randomUUID();
    await db.query("insert into billing.user_credits values($1,1)",[member]);
    assert.equal(await take(stale,"b".repeat(64)),"held");
    assert.equal(await take(missing,"c".repeat(64),member),"held");
    assert.equal(await recoverHolds(),0);
    await db.exec("update compute_provision_holds set created_at=now()-interval '74 minutes' where state='held'");
    assert.equal(await recoverHolds(),0);
    await db.exec("update compute_provision_holds set created_at=now()-interval '76 minutes' where state='held'");
    await db.query("delete from billing.user_credits where user_id=$1",[member]);
    await restore(await db.dumpDataDir("none"));
    await tick(503,null,true);
    assert.equal(await balance(),1);
    assert.equal(await val("select state v from compute_provision_holds where id=$1",[stale]),"review");
    assert.equal(await val("select state v from compute_provision_holds where id=$1",[missing]),"held");
    assert.equal(await take(randomUUID(),"b".repeat(64)),"duplicate");
    assert.equal(await finish(stale,"completed"),false);
    assert.equal(await balance(),1);
    await db.query("insert into billing.user_credits values($1,0.93)",[member]);
    await tick(503,1);
    await tick(200,0);
    assert.equal(await val("select credit_balance::float v from billing.user_credits where user_id=$1",[member]),1);
    assert.equal(await val("select count(*)::int v from compute_provision_holds where released_at is null"),0);
    assert.equal(await val("select has_function_privilege('authenticated','public.recover_compute_holds()','EXECUTE') v"),false);
    assert.equal(await val("select has_function_privilege('service_role','public.recover_compute_holds()','EXECUTE') v"),true);
    assert.equal(await val("select has_table_privilege('authenticated','public.compute_provision_holds','SELECT') v"),false);
    for (let n=0; n<51; n++) {
      assert.equal(await take(randomUUID(),n.toString(16).padStart(64,"0"),owner,0.001),"held");
    }
    assert.equal(await balance(),0.949);
    await db.exec("update compute_provision_holds set created_at=now()-interval '76 minutes' where state='held'");
    assert.equal(await recoverHolds(),50);
    assert.equal(await balance(),0.999);
    assert.equal(await recoverHolds(),1);
    assert.equal(await recoverHolds(),0);
    assert.equal(await balance(),1);
    const journalState = await snapshot();
    for (const name of migrations) await db.exec(sql(name));
    assert.deepEqual(await snapshot(),journalState);
    console.log("PASS journal rollback, duplicate suppression, restart, lost release reply, failure refund, 75-minute expiry and isolated wallet outage");

    // The Linode adapter must route both success and rollback through its
    // receipt. A lost reply to either write may never trigger a second
    // provider request, a direct wallet fallback or another release.
    const {vmProvisionHold} = load("lib/services/compute/providers/linode/provision-hold.ts",{
      "node:crypto":require("node:crypto"),
    });
    let loseBegin = false, loseEnd = false;
    const gateway = {
      async rpc(name,params) {
        assert(["begin_compute_hold","finish_compute_hold"].includes(name));
        const args=Object.keys(params).map((key,i)=>key+"=>$"+(i+1));
        const data=await val("select public."+name+"("+args.join(",")+") v",Object.values(params));
        if ((name==="begin_compute_hold" && loseBegin) || (name==="finish_compute_hold" && loseEnd)) {
          throw Error("Lost acknowledgment after commit");
        }
        return {data,error:null};
      },
    };
    const reserveVM = key => flow.reserveProvision({
      userId:owner, initialCost:0, hourlyRate:rate,
      hold:vmProvisionHold(gateway,owner,"provider-label-"+key,key),
    });
    loseBegin=true;
    const ambiguous=await reserveVM("request-one");
    assert.equal(ambiguous.ok,false);
    assert.equal(ambiguous.reason,"unavailable");
    assert.equal(await balance(),1-rate);
    loseBegin=false;
    assert.equal((await reserveVM("request-one")).reason,"duplicate");
    await db.exec("update compute_provision_holds set created_at=now()-interval '76 minutes' where state='held'");
    await tick(503,1);
    assert.equal(await balance(),1);
    assert.equal((await reserveVM("request-one")).reason,"duplicate");
    const canceled=await reserveVM("request-two");
    assert(canceled.ok);
    await flow.releaseProvision(canceled.reservation,"failed");
    await flow.releaseProvision(canceled.reservation,"failed");
    assert.equal(await balance(),1);
    const success=await reserveVM("request-three");
    assert(success.ok);
    const committed = await val(`insert into public.servers
      (owner_id,name,provider,linode_id,ip,status,location,plan_slug,hourly_cost,details)
      values ($1,'confirmed','linode',94,'192.0.2.24','running','us-east','linode:a',$2,'{}')
      returning billing_service_id v`,[owner,rate]);
    loseEnd=true;
    await deploy(success.reservation,committed);
    assert.equal(await balance(),1);
    loseEnd=false;
    await success.reservation.hold.finish("completed");
    assert.equal(await balance(),1);
    assert.equal(refundCalls,2,"journal must not fall back to legacy wallet credit");
    assert.equal((await reserveVM("request-three")).reason,"duplicate");
    assert.equal(await val("select count(*)::int v from compute_provision_holds where length(request_key)<>64"),0);
    await tick(200,0);
    console.log("PASS actual reservation adapter and scheduler, duplicate keys, lost debit/credit responses, no legacy credit fallback");
  } finally {await db.close();}
}
main().catch(e=>{console.error(e.message,e.detail,e.where,e.stack);process.exitCode=1;});
