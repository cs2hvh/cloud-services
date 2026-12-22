// Mocked teardown check. No real provider or database calls.
const ts = require('typescript');
const assert = require('node:assert/strict');
const fs = require('node:fs');
function load(path, imports) {
 const source = fs.readFileSync(require('node:path').resolve(__dirname,'../..',path),'utf8');
 const text = ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022},reportDiagnostics:true});
 assert.equal(text.diagnostics.length,0);
 const result = {};
 new Function('exports','require',text.outputText)(result, name => imports[name] ?? {});
 return result;
}

(async()=>{
 let debits=0, closures=0, legacy=0, drop=false;
 const billing=load('config/billing-flow.ts',{
  '@/lib/supabase/queries/billing':{Billing:{deduct:async()=>debits++,save_transaction:async()=>{}}},
  '@/lib/billing/meters':{closeMeter:async()=>{if(drop)throw Error('meter');closures++}},
  '@/lib/billing/service-label':{serviceLabel:()=>''},
 });
 const run=serviceType=>billing.closeActiveBilling({userId:'sample',serviceId:'sample',serviceType,closeActive:async()=>{legacy++;return 15}});
 await run('compute');
 assert.deepEqual([debits,closures,legacy],[0,1,1]);
 drop=true;
 await assert.rejects(run('compute'),/meter/);
 assert.equal(debits,0);
 drop=false;
 await run('database');
 assert.equal(debits,1);
 const query={select(){return this},eq(){return this},maybeSingle:async()=>({data:{id:9,provider:'linode',linode_id:99}})};
 const svc=load('lib/services/compute/server-lifecycle.ts',{
  '@/lib/supabase/server':{createWorkerClient:async()=>({from:()=>query})},
  '@/lib/services/compute/providers/linode/lifecycle':{deleteLinodeInstance:async()=>{throw Error('offline')}},
  '@/config/billing-flow':billing,
 });
 const before=closures;
 assert.equal((await svc.destroyServer(9)).success,false);
 assert.equal(closures,before);
 const credit=load('lib/billing/credits.ts',{'@/lib/supabase/server':{createServiceClient:async()=>({
  schema(){return this},from(){return this},select(){return this},eq(){return this},maybeSingle:async()=>({data:null}),delete(){return {eq:async()=>({error:{message:'offline'}})}}
 })}});
 await assert.rejects(credit.BillingCredits.closeActiveCompute({serviceId:'sample'}),/Unable to close/);
 console.log('PASS admin isolation: compute v2 only, failed meter close, non-compute behavior, provider failure, rejected legacy deletion');
})().catch(e=>{console.error(e);process.exitCode=1});
