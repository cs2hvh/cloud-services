import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { AuditLogService } from "@/lib/audit";
import { acquireVmMutation } from "@/lib/services/compute/mutation-lock";
import { LinodeClient } from "@/lib/services/linode/client";
import {
  eligibleTargets, inspectAttachments, MobilityError, readInstance, verifyOwner,
  type Action, type Instance, type ManagedVM, type MobilityRequest, type Target,
} from "./mobility-eligibility";

const ACTIVE = ["submitting", "observing", "review"];
const TABLE = "vm_mobility_operations";
const UNAVAILABLE = "The operation record is temporarily unavailable. Check activity before retrying.";
const REVIEW_MS = 2 * 60 * 60_000;

type State = "submitting" | "observing" | "review" | "failed" | "completed";
export interface MobilityRecord {
  id: string; server_id: number; owner_id: string; provider_id: number; action: Action; state: State;
  transition_token: string | null;
  target: Target; source_ip: string; target_provider_id: number | null; target_server_id: number | null;
  target_label: string | null; requested_label: string | null; created_at: string; layout: string[];
  source_type: string; source_region: string;
}

function project(row: MobilityRecord) {
  const message = {
    submitting: "Request recorded. Checking the provider response.",
    observing: "Operation in progress. The result will be verified before any rate change.",
    review: "Confirmation is overdue. Contact support with this operation ID. Do not resubmit.",
    failed: "The operation was rejected. Check the source and try a new request.",
    completed: row.action === "clone" ? "Clone ready. Start it when you are ready to use it." : "Changes verified.",
  }[row.state];
  return {
    id: row.id, action: row.action, state: row.state, message,
    server_id: row.target_server_id ?? row.server_id, created_at: row.created_at,
  };
}
export type MobilityStatus = ReturnType<typeof project>;
export type MobilityOverview = {
  eligible: boolean; reason: string | null; currentHourlyUSD: number;
  clone: Target | null; migrations: Target[]; upgrade: Target | null;
  operations: MobilityStatus[];
};

export async function loadSource(db: SupabaseClient, serverId: number, owner: string): Promise<ManagedVM> {
  const { data, error } = await db.from("servers")
    .select("id,name,owner_id,provider,linode_id,location,plan_slug,hourly_cost,status,ip,billing_service_id,backups:details->linode->>backups_enabled")
    .eq("id", serverId).eq("owner_id", owner).maybeSingle();
  if (error) throw new MobilityError(503, "Could not verify this server.");
  if (!data || data.owner_id !== owner) throw new MobilityError(404, "Server not found.");
  const id = Number(data.linode_id);
  if (data.provider !== "linode" || !Number.isSafeInteger(id) || id < 1 || !data.billing_service_id) {
    throw new MobilityError(422, "Mobility is unavailable for this server.");
  }
  return { ...data, linode_id: id, ip: String(data.ip).replace(/\/32$/, "") } as ManagedVM;
}

export async function previewMobility(db: SupabaseClient, serverId: number, owner: string): Promise<MobilityOverview> {
  const source = await loadSource(db, serverId, owner);
  const { data: history, error } = await db.from(TABLE)
    .select("id,action,state,server_id,target_server_id,created_at")
    .eq("server_id", serverId).eq("owner_id", owner)
    .order("created_at", { ascending: false }).limit(5);
  if (error) throw new MobilityError(503, UNAVAILABLE);
  const operations = ((history ?? []) as MobilityRecord[]).map(project);
  const overview = { currentHourlyUSD: Number(source.hourly_cost), operations };
  try {
    if (operations.some(item => ACTIVE.includes(item.state))) {
      throw new MobilityError(409, "Finish the current operation before starting another.");
    }
    const { quotes } = await eligibleTargets(db, source);
    const possible = Boolean(quotes.clone || quotes.migrations.length || quotes.upgrade);
    return { ...overview, ...quotes, eligible: possible, reason: possible ? null : "No supported destinations are available." };
  } catch (err) {
    if (!(err instanceof MobilityError) || err.status !== 409) throw err;
    return { ...overview, clone: null, upgrade: null, migrations: [], eligible: false, reason: err.message };
  }
}

async function audit(row: MobilityRecord) {
  await AuditLogService.create({
    user_id: row.owner_id, user_role: "user", service_type: "compute", action: "update",
    service_id: String(row.server_id), metadata: {
      operation: "compute." + row.action, operation_id: row.id, state: row.state,
      destination: row.target.region, hourly_usd: row.target.hourlyUSD,
    },
  }).catch(() => console.warn("[mobility] Audit unavailable", row.id));
}

async function record(db: SupabaseClient, op: MobilityRecord, state: State, result: Record<string, unknown> = {}) {
  const token = randomUUID();
  const { data, error } = await db.rpc("record_vm_mobility", {
    p_id: op.id, p_state: state, p_result: { ...result, transition_token: token },
  });
  const next = (Array.isArray(data) ? data[0] : data) as MobilityRecord | undefined;
  if (error || !next) throw new MobilityError(503, UNAVAILABLE);
  // Two workers may both have read the previous state. Only the receipt
  // returned under the SQL row lock can identify who completed the change.
  if (next.transition_token === token && next.state !== "observing") await audit(next);
  return next;
}

async function previous(db: SupabaseClient, owner: string, vm: number, request: MobilityRequest) {
  const { data, error } = await db.from(TABLE).select("*").eq("owner_id", owner)
    .eq("request_id", request.request_id).maybeSingle();
  if (error) throw new MobilityError(503, UNAVAILABLE);
  if (!data) return null;
  const old = data as MobilityRecord;
  if (old.server_id !== vm || old.action !== request.action || old.target.hourlyUSD !== request.expected_hourly_usd ||
      (request.action === "clone" && old.requested_label !== request.label) ||
      (request.action === "migrate" && old.target.region !== request.region)) {
    throw new MobilityError(409, "This request ID is already associated with a different operation.");
  }
  return project(old);
}

export async function submitMobility(db: SupabaseClient, vm: number, owner: string, request: MobilityRequest) {
  // Resolve ownership even on replay. Never use the request ID to fetch a
  // different customer's recorded result.
  await loadSource(db, vm, owner);
  const prior = await previous(db, owner, vm, request);
  if (prior) return prior;
  const lease = await acquireVmMutation(vm, request.action, 7200);
  let op: MobilityRecord | undefined;
  let profile: number;
  try {
    const source = await loadSource(db, vm, owner);
    const selection = await eligibleTargets(db, source, request);
    if (!selection.target) throw new MobilityError(409, "The selected option is unavailable.");
    profile = selection.resources.profile;
    const label = request.action === "clone" ? request.label : null;
    // A private, unique correlation label allows a worker to find a newly
    // allocated clone if the POST response is lost. No retry of that POST.
    const targetLabel = label ? "vm-" + randomUUID().replaceAll("-", "") : null;
    const { data, error } = await db.rpc("begin_vm_mobility", { p: {
      server_id: vm, provider_id: source.linode_id, owner_id: owner, source_region: source.location,
      source_type: source.plan_slug.replace(/^linode:/, ""), source_rate: source.hourly_cost,
      source_ip: selection.resources.ip, confirm_name: request.confirm_name, lease_token: lease.token,
      action: request.action, request_id: request.request_id, target: selection.target,
      layout: selection.resources.layout, requested_label: label, target_label: targetLabel,
    } });
    if (error) {
      if (error.message?.includes("insufficient credit")) throw new MobilityError(402, "Not enough credit for the one-hour clone hold.");
      if (error.message?.includes("instance quota")) throw new MobilityError(409, "Your server limit has been reached.");
      if (error.message?.includes("invalid quote")) throw new MobilityError(409, "The rate cannot be confirmed for this machine.");
      throw new MobilityError(503, UNAVAILABLE);
    }
    op = (Array.isArray(data) ? data[0] : data) as MobilityRecord;
    if (!op?.id) throw new MobilityError(503, UNAVAILABLE);
  } finally {
    if (!op?.id) await lease.release();
  }

  const path = `/linode/instances/${op.provider_id}`;
  let targetId: number | null = null;
  try {
    switch (request.action) {
      case "clone": {
        const result = await LinodeClient.post<Instance>(path + "/clone", {
          label: op.target_label, region: op.target.region, type: op.target.type,
          configs: [profile], private_ip: false, backups_enabled: false,
        });
        if (result && Number.isSafeInteger(result.id) && result.id > 0 &&
            result.id !== op.provider_id && result.label === op.target_label) targetId = result.id;
        break;
      }
      case "migrate":
        await LinodeClient.post(path + "/migrate", { region: op.target.region, type: "cold", upgrade: false });
        break;
      case "upgrade":
        await LinodeClient.post(path + "/mutate", { allow_auto_disk_resize: false });
        break;
    }
  } catch (err) {
    const status = (err as { status?: number })?.status;
    if (status && status >= 400 && status < 500 && status !== 408) {
      return project(await record(db, op, "failed"));
    }
    // A lost response is ambiguous. Persist the hold and unique label until
    // inventory proves completion or the operation enters manual review.
    console.warn("[mobility] Submission unconfirmed", op.id);
  }
  return project(await record(db, op, "observing", { provider_id: targetId }));
}

async function cloneTarget(op: MobilityRecord) {
  if (!op.target_label) throw new MobilityError(409, "Clone identity unavailable.");
  if (op.target_provider_id) return readInstance(op.target_provider_id);
  const result = await LinodeClient.get<{ data: Instance[] }>("/linode/instances", {
    headers: { "X-Filter": JSON.stringify({ label: op.target_label }) }, params: { page_size: 25 },
  });
  const matches = result.data.filter(item => item.label === op.target_label && item.id !== op.provider_id);
  if (matches.length !== 1) return null;
  return matches[0];
}

function timestamp(value: string) {
  return Date.parse(/Z$|[+-]\d\d:\d\d$/.test(value) ? value : value + "Z");
}

async function verifiedResult(op: MobilityRecord) {
  const clone = op.action === "clone";
  const vm = clone ? await cloneTarget(op) : await readInstance(op.provider_id);
  if (!vm || !Number.isSafeInteger(vm.id) || vm.id < 1) return null;
  if (clone && (vm.label !== op.target_label || vm.id === op.provider_id ||
    !(timestamp(vm.created) >= timestamp(op.created_at) - 60_000))) return null;
  verifyOwner(vm, clone ? op.target_provider_id ?? vm.id : op.provider_id, op.owner_id);
  if (vm.status !== "offline" && (clone || vm.status !== "running")) return null;
  if (vm.type !== op.target.type || vm.region !== op.target.region || vm.disk_encryption !== "enabled" ||
      vm.backups?.enabled !== false || vm.specs.disk !== op.target.diskGB * 1024 ||
      vm.specs.memory !== op.target.memoryMB || vm.specs.vcpus !== op.target.vcpus) return null;
  const resources = await inspectAttachments(vm);
  if (resources.layout.join("/") !== op.layout.join("/") ||
      (op.action === "migrate" && resources.addressRegion !== op.target.region) ||
      ((clone || op.action === "migrate") && resources.ip === op.source_ip.replace(/\/32$/, ""))) return null;
  return {
    provider_id: vm.id, label: vm.label, ip: resources.ip, ipv6: vm.ipv6,
    region: vm.region, type: vm.type, status: vm.status === "offline" ? "stopped" : "running",
  };
}

/** Only read from the provider. Finalization runs under a database row lock
 * and is safe if an immediate check and a scheduled sweep overlap. */
export async function reconcileMobility(db: SupabaseClient, limit = 10) {
  const { data, error } = await db.from(TABLE).select("*").in("state", ACTIVE)
    .order("checked_at").limit(Math.min(25, Math.max(1, Math.floor(limit))));
  if (error) throw new MobilityError(503, UNAVAILABLE);
  const totals = { checked: 0, completed: 0, failed: 0, pending: 0, review: 0 };
  for (const op of (data ?? []) as MobilityRecord[]) {
    totals.checked++;
    let result;
    try {
      const source = await loadSource(db, op.server_id, op.owner_id);
      if (source.linode_id === op.provider_id) result = await verifiedResult(op);
    } catch {
      console.warn("[mobility] No verified outcome yet", op.id);
    }
    const expired = Date.now() - timestamp(op.created_at) >= REVIEW_MS;
    let next: MobilityRecord;
    try {
      next = result ? await record(db, op, "completed", result)
        : await record(db, op, expired ? "review" : "observing");
    } catch {
      // A failed local billing update must not starve other pending operations.
      // Recheck on the next sweep. Never compensate with an unverified DELETE.
      console.error("[mobility] Unable to finalize operation", op.id);
      try { next = await record(db, op, "review"); }
      catch {
        totals.review++;
        continue;
      }
    }
    if (next.state === "completed") totals.completed++;
    else if (next.state === "failed") totals.failed++;
    else if (next.state === "review") totals.review++;
    else totals.pending++;
  }
  return totals;
}
