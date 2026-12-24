import type { SupabaseClient } from "@supabase/supabase-js";
import { acquireVmMutation, VmLockError } from "@/lib/services/compute/mutation-lock";
import { LinodeClient } from "@/lib/services/linode/client";
import type { LinodeInstance } from "@/lib/services/linode/types";
import { BillingCredits } from "./credits";

type Intent = {
  server_id: number; service_id: string; owner_id: string; instance_id: number;
  kind: "allocating" | "resizing" | "restoring"; started_key: string;
  expected_type: string; backup_id: string | null;
  resize: null | {
    type: string; hourly: number; monthly: number; backupsHourly: number;
    plan: { vcpus: number; memoryMB: number; diskGB: number; class: string };
  };
};
type RestoreEvent = {
  entity?: { id: number; type: string }; secondary_entity?: { id: number } | null;
  action: string; status: string; created: string;
};

export function restoreCompleted(events: RestoreEvent[], intent: Intent) {
  const start = Date.parse(intent.started_key);
  if (!intent.backup_id || !Number.isFinite(start)) return false;
  const matching = events.filter(event => {
    const at = Date.parse(/Z$|[+-]\d\d:\d\d$/.test(event.created) ? event.created : event.created + "Z");
    return event.entity?.type === "linode" && Number(event.entity.id) === intent.instance_id &&
      event.action === "backups_restore" && at >= Math.floor(start / 1000) * 1000;
  });
  return matching.length === 1 && ["finished", "successful"].includes(matching[0].status) &&
    String(matching[0].secondary_entity?.id) === intent.backup_id;
}

async function verifyAndFinish(db: SupabaseClient, intent: Intent): Promise<"deferred" | "review" | "repaired"> {
  const { data: server, error } = await db.from("servers")
    .select("details, location, hourly_cost").eq("provider", "linode")
    .eq("id", intent.server_id).eq("owner_id", intent.owner_id)
    .eq("linode_id", intent.instance_id).eq("billing_service_id", intent.service_id)
    .eq("status", "provisioning").is("billing_end", null).maybeSingle();
  if (error) throw error;
  if (!server || server.details?.provisioning?.started_at !== intent.started_key) return "deferred";

  const { data: meter, error: meterError } = await db.schema("billing").from("service_meters")
    .select("id").eq("service_type", "compute").eq("service_id", intent.service_id)
    .eq("user_id", intent.owner_id).eq("status", "active").is("ended_at", null).maybeSingle();
  if (meterError) throw meterError;
  // An interrupted wallet movement cannot be recovered by issuing a second one.
  if (!meter || !(Number(server.hourly_cost) > 0)) return "review";
  const instance = await LinodeClient.request<LinodeInstance>(
    "GET", `/linode/instances/${intent.instance_id}`, undefined, { retry: false, timeout: 4500 },
  );
  if (instance.id !== intent.instance_id || !instance.tags?.includes("panel") ||
      !instance.tags.includes("owner:" + intent.owner_id) || instance.region !== server.location ||
      instance.type !== intent.expected_type) return "review";
  if (!["offline", "running"].includes(instance.status)) return "deferred";
  if (intent.kind === "restoring") {
    const response = await LinodeClient.request<{ data: RestoreEvent[] }>("GET", "/account/events", undefined, {
      headers: { "X-Filter": JSON.stringify({ "entity.type": "linode", "entity.id": instance.id, action: "backups_restore" }) },
      params: { page_size: 100 }, timeout: 4500, retry: false,
    });
    if (!restoreCompleted(response.data, intent)) return "review";
  }

  const details = server.details;
  const linode = { ...details.linode, ipv6: instance.ipv6 };
  const changes: Record<string, unknown> = {
    status: instance.status === "running" ? "running" : "stopped",
    details: { ...details, linode, provisioning: {
      stage: "complete", started_at: intent.started_key, completed_at: new Date().toISOString(),
      message: "Server state verified.", progress: 100,
    } },
  };
  if (intent.kind === "allocating") {
    if (instance.status !== "running" || !instance.ipv4?.length) return "review";
    changes.ip = instance.ipv4[0];
  }
  if (intent.kind === "resizing") {
    const q = intent.resize;
    if (!q || q.type !== instance.type || !(q.hourly > 0) || !(q.monthly > 0) ||
        q.plan?.vcpus !== instance.specs.vcpus || q.plan.memoryMB !== instance.specs.memory ||
        !(q.plan.diskGB > 0) || instance.backups?.enabled !== (q.backupsHourly > 0)) return "review";
    Object.assign(changes, {
      cpu_cores: q.plan.vcpus, memory_mb: q.plan.memoryMB, disk_gb: q.plan.diskGB,
      plan_slug: "linode:" + q.type, hourly_cost: q.hourly, monthly_cost: q.monthly,
      tier: ["nanode", "standard"].includes(q.plan.class) ? "shared" : "dedicated",
    });
    Object.assign(linode, { type: q.type, class: q.plan.class, backups_hourly_usd: q.backupsHourly || null,
      backups_plan_type: q.backupsHourly ? q.type : null });
  }
  const write = await db.from("servers").update(changes)
    .eq("id", intent.server_id).eq("provider", "linode").eq("owner_id", intent.owner_id)
    .eq("linode_id", instance.id).eq("billing_service_id", intent.service_id).is("billing_end", null)
    .eq("status", "provisioning").eq("details->provisioning->>started_at", intent.started_key)
    .select("id").maybeSingle();
  if (write.error) throw write.error;
  if (!write.data) return "deferred";
  if (intent.kind === "resizing" && intent.resize) {
    await BillingCredits.rerateActiveCompute({ serviceId: intent.service_id, hourlyRate: intent.resize.hourly });
  }
  return "repaired";
}

// Existing fleet cron, no provider writes or monetary retries. Original
// deployment and restore polling has up to 60 minutes to finish first.
export async function recoverComputeOperations(db: SupabaseClient, deadline: number) {
  const report = { repaired: 0, review: 0, deferred: 0, errors: 0, holdsToVerify: 0 };
  const { data, error } = await db.schema("billing").from("compute_recovery_intents")
    .select("*").lt("captured_at", new Date(Date.now() - 75 * 60_000).toISOString())
    .order("last_checked_at", { nullsFirst: true }).order("captured_at").limit(100);
  if (error) throw error;
  for (const intent of (data ?? []) as Intent[]) {
    if (Date.now() >= deadline) { report.deferred++; continue; }
    try {
      const lease = await acquireVmMutation(intent.server_id, "recovery", 180);
      try {
        // Leave review items visible without starving newly eligible VMs.
        const seen = await db.schema("billing").from("compute_recovery_intents")
          .update({ last_checked_at: new Date().toISOString() })
          .eq("server_id", intent.server_id).eq("started_key", intent.started_key);
        if (seen.error) throw seen.error;
        const result = await verifyAndFinish(db, intent);
        report[result]++;
        if (result === "repaired" && intent.kind === "allocating") report.holdsToVerify++;
      } finally {
        await lease.release();
      }
    } catch (e) {
      if (e instanceof VmLockError && e.status === 409) report.deferred++;
      else report.errors++;
    }
  }
  return report;
}
