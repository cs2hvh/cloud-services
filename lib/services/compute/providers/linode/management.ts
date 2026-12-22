import { z } from "zod";
import { LinodeClient } from "@/lib/services/linode/client";
import { instanceAddresses } from "./network";

export const settingsChange = z.discriminatedUnion("action", [
  z.object({ action: z.literal("watchdog"), enabled: z.boolean() }).strict(),
  z.object({ action: z.literal("maintenance"), policy: z.enum(["migrate", "restart"]) }).strict(),
  z.object({ action: z.literal("tags"), tags: z.array(z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/)).max(12) }).strict(),
  z.object({
    action: z.literal("schedule"),
    day: z.enum(["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]),
    window: z.string().regex(/^W([02468]|1[02468]|2[02])$/),
  }).strict(),
  z.object({
    action: z.literal("reverse_dns"), address: z.string().ip(),
    hostname: z.string().trim().max(253).toLowerCase()
      .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/).nullable(),
  }).strict(),
]);

type Instance = {
  id: number;
  tags?: string[];
  watchdog_enabled?: boolean;
  maintenance_policy?: string;
  backups?: { enabled: boolean; last_successful?: string | null; schedule?: { day?: string; window?: string } };
};

const tenantTag = "customer:";
function projectSettings(instance: Instance) {
  const backup = instance.backups;
  return {
    tags: (instance.tags ?? []).filter(tag => tag.startsWith(tenantTag)).map(tag => tag.slice(tenantTag.length)),
    watchdog: instance.watchdog_enabled ?? null,
    maintenance: instance.maintenance_policy === "linode/migrate" ? "migrate" as const
      : instance.maintenance_policy === "linode/power_off_on" ? "restart" as const : null,
    backups: {
      enabled: backup?.enabled ?? null,
      last_successful: backup?.last_successful ?? null,
      day: backup?.schedule?.day ?? null,
      window: backup?.schedule?.window ?? null,
    },
  };
}
export type VMSettings = ReturnType<typeof projectSettings>;
export type SettingsChange = z.infer<typeof settingsChange>;
export class UnavailableChange extends Error {}

async function load(id: number) {
  const instance = await LinodeClient.get<Instance>(`/linode/instances/${id}`);
  if (instance?.id !== id) throw new Error("Missing instance details");
  return instance;
}

export async function getSettings(id: number) {
  return projectSettings(await load(id));
}

export async function updateSettings(id: number, change: SettingsChange) {
  const path = `/linode/instances/${id}`;
  if (change.action === "reverse_dns") {
    const rows = instanceAddresses(await LinodeClient.get(`${path}/ips`), id);
    const row = rows?.find(item => item.scope === "public" && item.address === change.address);
    if (!row) throw new UnavailableChange("Select a currently assigned public address.");
    if (change.hostname === null && row.family !== "IPv4") {
      throw new UnavailableChange("Only public IPv4 addresses support this reset.");
    }
    const endpoint = `${path}/ips/${encodeURIComponent(change.address)}`;
    const detail = await LinodeClient.get<{address:string; public:boolean; linode_id:number; assigned_entity?:{type:string; id:number} | null}>(endpoint);
    // A public address can move to another resource after inventory was read.
    if (detail?.address !== change.address || !detail.public || detail.linode_id !== id ||
        (detail.assigned_entity && (detail.assigned_entity.type !== "linode" || detail.assigned_entity.id !== id))) {
      throw new UnavailableChange("Address assignment changed. Refresh and choose the current address.");
    }
    await LinodeClient.put(endpoint, { rdns: change.hostname });
    return { saved: true };
  }
  const current = await load(id);
  let changes: Record<string, unknown>;
  switch (change.action) {
    case "watchdog":
      changes = { watchdog_enabled: change.enabled };
      break;
    case "tags": {
      // Updating tags replaces the whole array. Preserve platform tags verbatim.
      if (!Array.isArray(current.tags)) throw new UnavailableChange("Unable to verify existing tags.");
      const keep = current.tags.filter(tag => !tag.startsWith(tenantTag));
      const unique = new Set(change.tags.map(tag => tenantTag + tag.toLowerCase()));
      changes = { tags: [...keep, ...unique] };
      break;
    }
    case "maintenance":
      changes = { maintenance_policy: change.policy === "migrate" ? "linode/migrate" : "linode/power_off_on" };
      break;
    case "schedule":
      if (!current.backups?.enabled) throw new UnavailableChange("Enable backups before scheduling them.");
      changes = { backups: { schedule: { day: change.day, window: change.window } } };
      break;
  }
  const updated = await LinodeClient.put<Instance>(path, changes);
  return { saved: true, settings: updated?.id === id ? projectSettings(updated) : await getSettings(id) };
}

type Event = {
  entity?: { id: number | string; type: string };
  created: string;
  status: string;
  action: string;
  percent_complete?: number | null;
  duration?: number | null;
};
const labels: Record<string, string> = {
  linode_create: "Server created", linode_boot: "Power on", linode_shutdown: "Shutdown",
  linode_reboot: "Restart", linode_resize: "Resize", linode_rebuild: "Rebuild",
  linode_migrate: "Migration", linode_clone: "Clone", linode_update: "Settings updated",
  linode_migrate_datacenter: "Region migration", linode_migrate_datacenter_create: "Region migration requested",
  linode_resize_create: "Resize requested", linode_resize_warm_create: "Warm resize requested",
  linode_mutate_create: "Plan upgrade requested", linode_poweroff_on: "Power cycle",
  linode_config_create: "Boot profile created", linode_config_update: "Boot profile updated",
  linode_config_delete: "Boot profile removed", linode_addip: "IP allocated", linode_deleteip: "IP released",
  disk_create: "Disk creation", disk_delete: "Disk removal", disk_update: "Disk update",
  disk_duplicate: "Disk clone", disk_resize: "Disk resize", firewall_apply: "Firewall application",
  linode_mutate: "Plan upgrade", linode_reboot_pending: "Restart scheduled",
  linode_snapshot: "Snapshot", linode_backup: "Backup", linode_delete: "Deletion",
  backups_enable: "Backups enabled", backups_cancel: "Backups disabled", backups_restore: "Restore",
  linode_rescue: "Rescue boot", linode_password_reset: "Password reset",
};

// Filter account events both upstream and here. Do not forward actors,
// messages, provider IDs or details of other resources.
export async function getInstanceActivity(id: number, since: string) {
  const filter = { "entity.type": "linode", "entity.id": id, "+order_by": "created", "+order": "desc" };
  const events = await LinodeClient.get<{ data: Event[] }>("/account/events", {
    params: { page_size: 100 }, headers: { "X-Filter": JSON.stringify(filter) },
  });
  return events.data
    .filter(event => event.entity?.type === "linode" && Number(event.entity.id) === id)
    .map(({ action, status, created, percent_complete, duration }) => ({
      action: Object.hasOwn(labels, action) ? labels[action] : "Server operation",
      status: ["failed", "finished", "notification", "scheduled", "started", "in_progress", "completed", "successful"].includes(status) ? status : "unknown",
      created: /Z$|[+-]\d\d:\d\d$/i.test(created) ? created : created + "Z",
      progress: typeof percent_complete === "number" ? Math.max(0, Math.min(100, percent_complete)) : null,
      duration: typeof duration === "number" && duration >= 0 ? duration : null,
    }))
    .filter(event => Date.parse(event.created) >= Date.parse(since) - 60_000)
    .sort((a, b) => Date.parse(b.created) - Date.parse(a.created));
}
export type VMEvent = Awaited<ReturnType<typeof getInstanceActivity>>[number];

export async function getTransfer(id: number, month: string) {
  const [year, number] = month.split("-").map(Number);
  const usage = await LinodeClient.get<{ bytes_in: number; bytes_out: number; bytes_total: number }>(
    `/linode/instances/${id}/transfer/${year}/${number}`
  );
  const { bytes_in, bytes_out, bytes_total } = usage;
  if (![bytes_in, bytes_out, bytes_total].every(value => Number.isSafeInteger(value) && value >= 0)) {
    throw new Error("Transfer data is unavailable");
  }
  return { month, bytes_in, bytes_out, bytes_total };
}

export async function getNetworkPolicies(id: number) {
  const path = `/linode/instances/${id}`;
  const result = await LinodeClient.get<{ data: Array<{
    status: string;
    rules: { inbound_policy: string; outbound_policy: string; effective_rule_count: number };
  }> }>(`${path}/firewalls`);
  // Never return other attached machines, rule contents, or account IDs.
  return result.data.map(({ status, rules }) => ({
    enabled: status === "enabled",
    inbound: rules.inbound_policy === "ACCEPT" ? "Allow" : rules.inbound_policy === "DROP" ? "Drop" : "Unknown",
    outbound: rules.outbound_policy === "ACCEPT" ? "Allow" : rules.outbound_policy === "DROP" ? "Drop" : "Unknown",
    rule_count: Number.isInteger(rules.effective_rule_count) ? rules.effective_rule_count : null,
  }));
}
export type Transfer = Awaited<ReturnType<typeof getTransfer>>;
export type NetworkPolicy = Awaited<ReturnType<typeof getNetworkPolicies>>[number];
