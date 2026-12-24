// Drive a full UTC day through the real worker scheduler with an in-memory
// fetch function. Never import a provider adapter, .env file or external client.
const ts = require("typescript");
const { readFileSync } = require("node:fs");
const assert = require("node:assert/strict");
const read = path => readFileSync(path, "utf8");

function load(path, bindings, env, fetch, logs) {
  const result = ts.transpileModule(read(path), {
    fileName:path, reportDiagnostics:true,
    compilerOptions:{ module:ts.ModuleKind.CommonJS, target:ts.ScriptTarget.ES2022 },
  });
  assert.equal(result.diagnostics.length,0,path);
  const out = {};
  const logger = { log:()=>{}, warn:()=>{}, error:message=>logs.push(message) };
  new Function("exports","require","process","fetch","console",result.outputText)(
    out, key => bindings[key] ?? {}, {env}, fetch, logger);
  return out;
}

async function main() {
  assert.match(read("workers/inference/wrangler.toml"),/crons\s*=\s*\["\* \* \* \* \*"\]/);
  const token = "offline-cron-fixture";
  const env = { BATCH_PROCESSOR_TOKEN: token, CONTROL_PLANE_URL:"https://control.invalid/" };
  const logs=[], calls=[];
  const cronAuth = load("lib/api/internal-cron-auth.ts", {
    crypto:require("node:crypto"),
  }, env, undefined, logs);
  const response = { ok:true, json:async()=>({}) };
  let now, status=200;
  async function mockedFetch(url, init) {
    assert.equal(new URL(url).origin, "https://control.invalid");
    const path = new URL(url).pathname;
    if (!path.startsWith("/api/internal/linode/")) return response;
    assert.equal(init.method,"POST");
    assert.equal(cronAuth.authorizeInternalCron({headers:new Headers(init.headers)}),true);
    calls.push([path.split("/").pop(),now.getUTCHours(),now.getUTCMinutes()]);
    return status===200 ? response : { ok:false, status, text:async()=>"unavailable" };
  }
  // Other scheduled jobs are independent of compute and must stay offline.
  class Router { use(){} get(){} post(){} route(){} onError(){} notFound(){} fetch(){} }
  const {scheduled} = load("workers/inference/src/index.ts",{
    hono:{ Hono: Router }, "hono/logger":{logger:()=>null}, "hono/cors":{cors:()=>null},
    "./lib/endpoint-health.ts":{runEndpointHealthSweep:async()=>{}},
    "./lib/media.ts":{runMediaJobSweep:async()=>{}},
    "@supabase/supabase-js":{createClient:()=>({schema:()=>({rpc:async()=>({data:0})})})},
  },env,mockedFetch,logs).default;
  async function tick(minute) {
    const jobs=[];
    now = new Date(Date.UTC(2026,11,22,0,minute));
    await scheduled({scheduledTime:now.getTime(),cron:"* * * * *"},env,{waitUntil:job=>jobs.push(job)});
    await Promise.all(jobs);
  }
  const expected=[];
  for(let minute=0;minute<1440;minute++){
    const h=Math.floor(minute/60),m=minute%60;
    await tick(minute);
    if(m%5===2) expected.push(["operations",h,m]);
    if(m===7) expected.push(["sync",h,m]);
    if(h%6===0 && m===15) expected.push(["reconcile",h,m]);
  }
  assert.deepEqual(logs,[]);
  assert.deepEqual(calls.sort(),expected.sort());
  assert.equal(calls.length,316);
  status=503;
  await tick(2);
  assert(logs.some(log=>String(log).includes("503")));
  console.log("PASS 1,440 offline ticks, 288 operations, 24 syncs, 4 reconciliations, scheduler credentials and 503 reporting");
}
main().catch(err=>{console.error(err);process.exitCode=1;});
