// Runs from compute-mobility-pglite.cjs. Use the actual orchestration,
// eligibility, pricing, lease and settlement code against its in-memory DB.
// The only service boundaries here are provider responses, catalog fixtures,
// an audit collector and a narrow Supabase query adapter.
const { buildSync } = require("esbuild");
const { compileFunction } = require("node:vm");
const { randomUUID } = require("node:crypto");
const assert = require("node:assert/strict");

function loadMobility(db, provider, audits) {
  const adapters = {
    "@/lib/audit": { AuditLogService: { create: async entry => { audits.push(entry.metadata); } } },
    "@/lib/admin/platform-settings": { getLinodeDeployEnabled: async () => true },
    "@/lib/services/linode/client": { LinodeClient: provider },
    "@/lib/supabase/server": { createWorkerClient: async () => db },
  };
  const bundle = buildSync({
    entryPoints: ["lib/services/compute/providers/linode/mobility.ts"],
    format: "cjs", platform: "node", bundle: true, write: false,
    external: [...Object.keys(adapters), "zod"],
  });
  const mod = { exports: {} };
  compileFunction(bundle.outputFiles[0].text, ["module", "exports", "require"])(mod, mod.exports, name => {
    if (Object.hasOwn(adapters, name)) return adapters[name];
    if (["zod", "node:crypto", "node:net"].includes(name)) return require(name);
    throw new Error("Unexpected workflow dependency: " + name);
  });
  return mod.exports;
}

function adapter(pg, catalog) {
  return {
    from(table) {
      const clauses = [];
      let order;
      const query = {
        select() { return this; },
        eq(key, value) { clauses.push(row => row[key] === value); return this; },
        in(key, values) { clauses.push(row => values.includes(row[key])); return this; },
        order(key, options) {
          order = (a, b) => String(a[key]).localeCompare(String(b[key])) * (options?.ascending === false ? -1 : 1);
          return this;
        },
        async list() {
          let rows = catalog[table];
          if (table === "servers" || table === "vm_mobility_operations") {
            const { rows: result } = await pg.query(`select to_jsonb(t) as value from public.${table} t`);
            rows = result.map(({ value }) => value);
          }
          assert.ok(rows, "Unexpected table " + table);
          return rows.filter(row => clauses.every(check => check(row))).sort(order);
        },
        async maybeSingle() {
          const rows = await this.list();
          assert.ok(rows.length <= 1);
          return { data: rows[0] ?? null };
        },
        async limit(n) { return { data: (await this.list()).slice(0, n) }; },
        async range(from, to) { return { data: (await this.list()).slice(from, to + 1) }; },
        then(resolve, reject) { return this.list().then(data => resolve({data}), reject); },
      };
      return query;
    },
    async rpc(fn, args) {
      const calls = {
        claim_vm_mutation: ["$1,$2,$3,$4", args.p_server_id, args.p_kind, args.p_token, args.p_seconds],
        release_vm_mutation: ["$1,$2", args.p_server_id, args.p_token],
        begin_vm_mobility: ["$1::jsonb", JSON.stringify(args.p)],
        record_vm_mobility: ["$1,$2,$3::jsonb", args.p_id, args.p_state, JSON.stringify(args.p_result)],
      };
      assert.ok(Object.hasOwn(calls, fn));
      const [params, ...values] = calls[fn];
      const call = `public.${fn}(${params})`;
      try {
        const statement = fn.endsWith("_vm_mutation") ? call : `to_jsonb(${call})`;
        const { rows } = await pg.query(`select ${statement} as data`, values);
        return rows[0];
      } catch (error) { return { error }; }
    },
  };
}

module.exports = async function workflow(pg, owner) {
  // The SQL fixture leaves the original VM stopped in us-west on type b.
  const sourceIP = "192.0.2.3";
  const newIP = "192.0.2.4";
  const profile = { id: 71, devices: { sda: {disk_id: 1001, volume_id: null} },
    interfaces: [{purpose: "public"}] };
  const disk = { id: 1001, status: "ready", size: 24576, disk_encryption: "enabled", filesystem: "ext4" };
  const vm = {
    id: 45, status: "offline", type: "b", region: "us-west", site_type: "core", label: "web",
    ipv4: [sourceIP], ipv6: null, tags: ["panel", "owner:" + owner],
    disk_encryption: "enabled", has_user_data: false, interface_generation: "legacy_config",
    placement_group: null, lke_cluster_id: null, backups: { enabled: false },
    specs: { disk: 25600, vcpus: 2, memory: 2048 },
  };
  const primary = { address: sourceIP, linode_id: 45, public: true, region: vm.region };
  const types = {
    b: { id: "b", ...vm.specs, successor: "c" },
    c: { id: "c", vcpus: 4, disk: 51200, memory: 4096, successor: null },
  };
  const regions = ["us-east", "us-west"].map(id => ({
    id, label: id, capabilities:["Linodes","Disk Encryption"], site_type:"core", status:"ok", is_active:true,
  }));
  const catalog = {
    linode_regions: regions,
    linode_images: [],
    linode_pricing: Object.keys(types).map(type_id => ({type_id,markup_pct:1.5,is_active:true})),
    linode_types: Object.values(types).map(t => ({
      id:t.id, label:t.id, class:"standard", vcpus:t.vcpus, memory_mb:t.memory, disk_mb:t.disk,
      hourly_usd:t.id === "b" ? 0.02 : 0.15, region_prices:t.id === "b" ? [{id:"us-east",hourly:0.04}] : [],
      is_active:true, backups_hourly_usd:null,
    })),
    linode_region_availability: regions.flatMap(r => Object.keys(types).map(type_id =>
      ({region_id:r.id, type_id, available:true}))),
  };
  const posts = [];
  const page = data => ({ data, page:1, pages:1, results:data.length });
  const provider = {
    async get(path) {
      switch (path) {
        case "/linode/types/b": return types.b;
        case "/linode/types/c": return types.c;
        case "/linode/instances/45": return vm;
        case "/linode/instances/45/disks": return page([disk]);
        case "/linode/instances/45/configs": return page([profile]);
        case "/linode/instances/45/ips":
          return { ipv4:{public:[primary],private:[],shared:[],reserved:[],vpc:[]}, ipv6:{global:[]} };
        case "/linode/instances/45/firewalls":
        case "/linode/instances/45/nodebalancers":
        case "/linode/instances/45/volumes": return page([]);
        default: throw new Error("Unexpected read " + path);
      }
    },
    async getAllPages(path) {
      if (path === "/regions") return regions;
      assert.equal(path, "/regions/us-east/availability");
      return Object.keys(types).map(plan => ({plan,region:"us-east",available:true}));
    },
    async post(path, body) {
      posts.push({ path, body });
      if (path.endsWith("/migrate")) throw { code:"TIMEOUT" }; // Accepted upstream, response lost.
      return {};
    },
  };
  const db = adapter(pg, catalog);
  const audits = [];
  const { previewMobility, submitMobility, reconcileMobility } = loadMobility(db, provider, audits);
  const preview = () => previewMobility(db, 1, owner);
  const submit = intent => submitMobility(db, 1, owner, intent);
  const reconcile = () => reconcileMobility(db);
  const inventory = async () => (await pg.query(`
    select s.location, host(s.ip) ip, s.plan_slug, s.cpu_cores, s.memory_mb, s.disk_gb,
           s.hourly_cost::float hourly, s.monthly_cost::float monthly, s.status,
           m.plan_key, a.hourly_rate::float active_rate, h.plan_key as history_plan,
           h.hourly_cost::float as history_rate, h.id::int as history_id, c.credit_balance::float as balance
    from public.servers s join billing.service_meters m on m.service_id=s.billing_service_id
    join billing.active_compute a on a.service_id=s.billing_service_id
    join billing.compute_meter_intervals h on h.service_id=s.billing_service_id and h.valid_to is null
    join billing.user_credits c on c.user_id=s.owner_id where s.id=1`)).rows;
  const action = {confirm_name:"web",acknowledge:true,request_id:randomUUID()};
  const migrate = { ...action, action:"migrate", region:"us-east", expected_hourly_usd:0.06 };
  const original = await inventory();
  assert.equal(original.length, 1);
  assert.equal(original[0].hourly, 0.03);
  const quote = await preview();
  assert.equal(quote.migrations.length, 1);
  assert.equal(quote.migrations[0].hourlyUSD, 0.06); // regional rate × agreed markup
  await assert.rejects(submit({...migrate, expected_hourly_usd:0.03}), /rate/);
  assert.equal(posts.length, 0);
  const receipt = await submit(migrate);
  assert.equal(receipt.state, "observing");
  assert.equal((await submit(migrate)).id, receipt.id);
  await assert.rejects(submit({...migrate, request_id: randomUUID()}), /busy/);
  assert.deepEqual(posts, [{path:"/linode/instances/45/migrate",body:{region:"us-east",type:"cold",upgrade:false}}]);
  async function pending(before, step) {
    const counts = await reconcile();
    assert.equal(counts.pending, 1, step + ": old, incomplete or conflicting provider data must not settle");
    assert.deepEqual(await inventory(), before, step + ": no renewal, re-rating or address update");
  }
  await pending(original,"old region");
  vm.region = "us-east";
  vm.status = "migrating";
  await pending(original,"transition");
  vm.status = "offline";
  await pending(original,"provider still reporting original IP");
  vm.ipv4 = [newIP];
  await pending(original,"address lists not synchronized");
  primary.address = newIP;
  await pending(original,"address still associated with old region");
  delete primary.region;
  await pending(original,"new IP before its region is reported");
  primary.region = vm.region;
  primary.public = false;
  await pending(original,"public interface still inconsistent");
  primary.public = true;
  disk.status = "not-ready";
  await pending(original,"disk still changing");
  disk.status = "ready";
  await Promise.all([reconcile(),reconcile()]);
  const migrated = await inventory();
  assert.equal(migrated.length, 1);
  assert.deepEqual(migrated[0], {
    ...original[0], location:"us-east",ip:newIP,hourly:0.06,monthly:43.2,active_rate:0.06,
    history_rate:0.06,history_id:migrated[0].history_id,
  });
  assert.notEqual(migrated[0].history_id, original[0].history_id);
  assert.equal((await submit(migrate)).state,"completed");
  assert.equal(audits.filter(e => e.operation_id === receipt.id && e.state === "completed").length, 1,
    "overlapping reconciliation checks must emit only one completion");
  assert.equal((await reconcile()).checked,0);
  assert.deepEqual(await inventory(),migrated);
  assert.equal(posts.length, 1);

  const upgrade = {...action, request_id:randomUUID(),action:"upgrade",expected_hourly_usd:0.06};
  types.b.successor = null;
  assert.equal((await preview()).upgrade,null);
  await assert.rejects(submit(upgrade), /no longer available/);
  types.b.successor = "c";
  const eligible = (await preview()).upgrade;
  assert.deepEqual([eligible.type, eligible.vcpus, eligible.memoryMB, eligible.diskGB, eligible.hourlyUSD],
    ["c",4,4096,50,0.06]); // successor would have a new list price, but this is a free upgrade
  await assert.rejects(submit({...upgrade,expected_hourly_usd:0.225}), /rate/);
  assert.equal(posts.length,1);
  const upgrading = await submit(upgrade);
  assert.equal(upgrading.state,"observing");
  assert.deepEqual(posts[1],{path:"/linode/instances/45/mutate",body:{allow_auto_disk_resize:false}});
  await pending(migrated, "original generation");
  vm.type = "c";
  await pending(migrated, "new type with old capacity");
  vm.specs = {disk:51200,vcpus:4,memory:4096};
  vm.status = "booting";
  await pending(migrated, "not booted");
  vm.status = "running";
  // A failure halfway through the actual SQL settlement must roll back
  // inventory, interval history, meter and wallet changes together.
  await pg.exec(`alter table billing.service_meters add constraint test_delay check (plan_key <> 'c')`);
  assert.equal((await reconcile()).review,1);
  assert.deepEqual(await inventory(), migrated);
  assert.equal((await submit(upgrade)).state, "review");
  vm.status = "migrating";
  assert.equal((await reconcile()).review,1);
  assert.equal(audits.filter(e => e.operation_id === upgrading.id && e.state === "review").length, 1);
  vm.status = "running";
  await pg.exec(`alter table billing.service_meters drop constraint test_delay`);
  assert.equal((await reconcile()).completed,1);
  const upgraded = await inventory();
  assert.equal(upgraded.length,1);
  assert.deepEqual(upgraded[0], {
    ...migrated[0], plan_slug:"linode:c",status:"running",cpu_cores:4,memory_mb:4096,disk_gb:50,
    plan_key:"c",history_plan:"c",history_id:upgraded[0].history_id,
  });
  assert.notEqual(upgraded[0].history_id, migrated[0].history_id);
  assert.equal((await reconcile()).checked,0);
  assert.equal((await submit(upgrade)).state, "completed");
  assert.equal(audits.filter(e => e.operation_id === upgrading.id && e.state === "completed").length, 1);
  assert.equal(posts.length,2);
  assert.deepEqual(await inventory(),upgraded);
  console.log("PASS: actual submission, delayed address and generation, idempotent retry, pricing, recovery and history.");
};
