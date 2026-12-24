import type { SupabaseClient } from "@supabase/supabase-js";
import { LinodeClient } from "@/lib/services/linode/client";
import type { LinodeInstanceStats } from "@/lib/services/linode/types";
import { monitorSamples } from "./providers/linode/observability";

interface Rule {
  server_id: number;
  owner_id: string;
  updated_at: string;
  cpu_percent: number | null;
  transfer_gb: number | null;
  maintenance: boolean;
}
interface VM {
  id: number;
  name: string;
  owner_id: string;
  linode_id: number;
  cpu_cores: number;
  status: string;
  created_at: string;
}
type Maintenance = { entity?: { type: string; id: number }; status: string; when?: string; start_time?: string; not_before?: string };
type Alert = { key: string; title: string; message: string };

// Bucket by sample time. Do not substitute 0 for missing readings or use
// an old series after a shutdown. The legacy endpoint sums cores.
export function recentCPU(points: readonly unknown[], cores: number, now: number, since: number) {
  if (!Number.isSafeInteger(cores) || cores < 1 || !Number.isFinite(since)) return null;
  const times = new Map<number, number>();
  for (const raw of points) {
    if (!Array.isArray(raw)) continue;
    const [at,value] = Array.isArray(raw[0]) ? raw[0] : raw;
    if (Number.isSafeInteger(at) && at >= Math.max(since,now - 15*60_000) && at <= now &&
        Number.isFinite(value) && value >= 0) times.set(at,Math.min(100, value/cores));
  }
  if (times.size < 3 || now - Math.max(...times.keys()) > 6*60_000 ||
      Math.max(...times.keys()) - Math.min(...times.keys()) < 10*60_000) return null;
  return Array.from(times.values()).reduce((a,b)=>a+b,0) / times.size;
}

export function maintenanceFor(entries: Maintenance[], id: number, now: number): Alert[] {
  const alerts: Alert[] = [];
  for (const entry of entries) {
    if (entry.entity?.type !== "linode" || entry.entity.id !== id ||
        !["pending","scheduled","started","in_progress"].includes(entry.status)) continue;
    const value = entry.when || entry.start_time || entry.not_before;
    if (!value) continue;
    const start = Date.parse(/Z$|[+-]\d\d:\d\d$/i.test(value) ? value : value + "Z");
    if (!Number.isFinite(start) || start < now - 24*3600_000) continue;
    const when = new Date(start).toISOString();
    alerts.push({key:"maintenance:"+when, title:"Host maintenance", message:"Maintenance window · " + when.slice(0,16).replace("T"," ") + " UTC."});
  }
  return alerts;
}

export async function checkVmAlerts(db: SupabaseClient, now = Date.now()) {
  const {data, error} = await db.from("vm_alert_rules").select("server_id,owner_id,cpu_percent,transfer_gb,maintenance,updated_at")
    .or("last_checked_at.is.null,last_checked_at.lt."+new Date(now - 10*60_000).toISOString())
    .order("last_checked_at",{ascending:true,nullsFirst:true}).order("server_id").limit(30);
  if (error || !data) throw new Error("Alert inventory unavailable");
  const rules: Rule[] = data;
  const summary = { checked:0, sent:0, failed:0, skipped:0 };
  if (!rules.length) return summary;
  const rows = await db.from("servers").select("id,name,owner_id,linode_id,cpu_cores,status,created_at")
    .eq("provider","linode").is("billing_end", null).in("id",rules.map(r=>r.server_id));
  if (rows.error || !rows.data) throw new Error("VM inventory unavailable");
  const machines: VM[] = rows.data;
  const maintenance = rules.some(r=>r.maintenance)
    ? await LinodeClient.getAllPages<Maintenance>("/account/maintenance").catch(()=>null) : [];

  async function check(rule: Rule) {
    const vm = machines.find(row => row.id === rule.server_id && row.owner_id === rule.owner_id);
    const warnings: string[] = [];
    const alerts: Alert[] = [];
    if (!vm || !(Number(vm.linode_id) > 0)) { summary.skipped++; }
    else {
      summary.checked++;
      const path = "/linode/instances/" + vm.linode_id;
      const date = new Date(now).toISOString();
      if (rule.maintenance) {
        if (!maintenance) warnings.push("Maintenance unavailable");
        else alerts.push(...maintenanceFor(maintenance,vm.linode_id,now));
      }
      if (rule.cpu_percent && vm.status === "running") {
        const stats = await LinodeClient.request<LinodeInstanceStats>("GET",path+"/stats",undefined,{timeout:4000,retry:false}).catch(()=>null);
        const since = Date.parse(vm.created_at);
        let average = recentCPU(stats?.data?.cpu ?? [], vm.cpu_cores, now, since);
        if (average == null && now - since >= 10 * 60_000) {
          const samples = await monitorSamples(vm.linode_id, { since, now, cpuOnly: true });
          // Monitor already returns percentages normalized by vCPU count.
          average = recentCPU(samples.map(row => [row.time * 1000, row.cpu]), 1, now, since);
        }
        if (average == null) warnings.push("Waiting for recent CPU samples");
        else if (average >= rule.cpu_percent) alerts.push({ key:"cpu:"+date.slice(0,13),
          title:"High CPU usage", message:`CPU averaged ${average.toFixed(1)}% over the last 15 minutes.` });
      }
      if (rule.transfer_gb) {
        const transfer = await LinodeClient.request<{used:number}>("GET",path+"/transfer",undefined,{timeout:4000,retry:false}).catch(()=>null);
        if (!transfer || !Number.isSafeInteger(transfer.used) || transfer.used < 0) warnings.push("Transfer unavailable");
        else if (transfer.used >= rule.transfer_gb * 1e9) alerts.push({ key:"transfer:"+date.slice(0,7),
          title:"Monthly transfer threshold reached", message:`Transfer reached ${(transfer.used/1e9).toFixed(2)} GB this month.` });
      }
      for (const alert of alerts) {
        const result = await db.rpc("emit_vm_alert",{
          p_server_id:vm.id, p_owner:vm.owner_id, p_event_key:alert.key, p_title:alert.title,
          p_message:vm.name + " · " + alert.message,
        });
        if (result.error) warnings.push("Notification delivery failed");
        else if (result.data === true) summary.sent++;
      }
    }
    const write = await db.from("vm_alert_rules").update({
      last_checked_at:new Date(now).toISOString(), last_error:warnings.join(". ") || null,
    }).eq("server_id",rule.server_id).eq("owner_id",rule.owner_id).eq("updated_at",rule.updated_at);
    if (write.error || warnings.some(w=>!w.startsWith("Waiting"))) summary.failed++;
  }
  // Bound concurrency across the shared provider account. Each rule is isolated.
  for (let i=0; i<rules.length;i+=5) {
    await Promise.all(rules.slice(i,i+5).map(r=>check(r).catch(()=>{ summary.failed++; })));
  }
  return summary;
}
