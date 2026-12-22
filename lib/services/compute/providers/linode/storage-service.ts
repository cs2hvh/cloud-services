import { after } from "next/server";
import { AuditLogService } from "@/lib/audit";
import { acquireVmMutation, VmLockError, type VmLease } from "@/lib/services/compute/mutation-lock";
import { LinodeClient } from "@/lib/services/linode/client";
import { createWorkerClient } from "@/lib/supabase/server";
import { pollLinodeInstance } from "./lifecycle";
import { readStorage, readStorageDetail, StorageError, type StorageServer } from "./storage";
import { isVolumeCommand, storageCommand, planStorageChange, submitStorageChange, type StorageCommand, type LocalCommand } from "./storage-actions";
import { startVolumeChange, observeVolume, VolumeUnconfirmed } from "./storage-volumes";

type Outcome = "accepted" | "rejected" | "unconfirmed" | "running" | "power_running";

async function audit(server: StorageServer, cmd: StorageCommand, outcome: Outcome) {
  try {
    const result = await AuditLogService.create({
      user_id: server.owner, user_role: "user", service_type: "compute", service_id: String(server.id),
      action: cmd.action.endsWith(".delete") ? "delete" : /\.(create|clone)$/.test(cmd.action) ? "create" : "update",
      metadata: {
        operation: `storage.${cmd.action}`, outcome,
        ...("disk_id" in cmd ? { disk_id: cmd.disk_id } : {}),
        ...("volume_id" in cmd ? { volume_id: cmd.volume_id } : {}),
        ...("size_gb" in cmd ? { size_gb: cmd.size_gb } : {}),
        ...("profile_id" in cmd ? { profile_id: cmd.profile_id } : {}),
        ...(cmd.action === "rescue.boot" ? { disk_ids: cmd.disk_ids } : {}),
        ...("size_mb" in cmd ? { size_mb: cmd.size_mb } : {}),
        ...(cmd.action === "profile.create" || cmd.action === "profile.update"
          ? { root_disk_id: cmd.root_disk_id, data_disk_id: cmd.data_disk_id, swap_disk_id: cmd.swap_disk_id, kernel: cmd.kernel }
          : {}),
      },
    });
    if (!result.success) console.error("[storage] audit unavailable", server.id, cmd.action);
  } catch {
    console.error("[storage] audit unavailable", server.id, cmd.action);
  }
}

async function confirmBoot(server: StorageServer, cmd: StorageCommand) {
  let confirmed = false;
  try {
    const result = await pollLinodeInstance(server.instanceId, { until: new Set(["running"]), timeoutMs: 180_000 });
    if (result.ok && result.instance?.id === server.instanceId && result.instance.status === "running") {
      const db = await createWorkerClient();
      const { data, error } = await db.from("servers").update({ status: "running" })
        .eq("id", server.id).eq("provider", "linode").eq("linode_id", server.instanceId)
        .eq("owner_id", server.owner).eq("status", "stopped").select("id").maybeSingle();
      confirmed = !!data && !error;
    }
  } catch {
    console.error("[storage] boot verification unavailable", server.id);
  }
  // The upstream instance status has no distinct rescue value. Observing
  // running confirms power only. The guest must be checked via the console.
  const powered = cmd.action === "rescue.boot" ? "power_running" : "running";
  await audit(server, cmd, confirmed ? powered : "unconfirmed");
  return confirmed;
}

function followUp(lease: VmLease, verify: () => Promise<boolean>, boot = false) {
  after(async () => {
    // An expired worker cannot replay a change. Only release after observing
    // the target. The token-bound lease expires on its own if verification fails.
    for (let i = 0; i < (boot ? 1 : 12); i++) {
      if (i > 0) await new Promise(resolve => setTimeout(resolve, 5000));
      try {
        if (await verify()) {
          await lease.release();
          return;
        }
      } catch (error) {
        if ((error as { code?: string })?.code === "AUTH") return;
      }
    }
  });
}

async function observePassword(diskId: number, started: number) {
  // Passwords cannot be read back. Only a new, matching completed event
  // proves the reset finished. Never attempt to log in to verify it.
  const filter = { "entity.type": "disks", "entity.id": diskId, action: "password_reset" };
  type Event = { action: string; status: string; created: string; entity?: { id: number; type: string } };
  const result = await LinodeClient.request<{data: Event[]}>("GET", "/account/events", undefined, {
    headers: { "X-Filter": JSON.stringify(filter) }, retry: false, timeout: 5000,
  });
  return result.data.some(e => {
    const when = Date.parse(e.created.endsWith("Z") ? e.created : e.created + "Z");
    return e.action === "password_reset" && e.entity?.type === "disks" && e.entity.id === diskId &&
      when >= Math.floor(started / 1000) * 1000 && ["completed", "finished"].includes(e.status);
  });
}

function observeLocal(server: StorageServer, cmd: LocalCommand, response: unknown) {
  const disk = cmd.action.startsWith("disk.");
  const created = (response as {id?: number} | null)?.id;
  const id = cmd.action === "disk.clone" || cmd.action === "disk.create" || cmd.action === "profile.create"
    ? created : "disk_id" in cmd ? cmd.disk_id : "profile_id" in cmd ? cmd.profile_id : undefined;
  return async () => {
    if (!id || !Number.isSafeInteger(id) || id < 1 || (cmd.action === "disk.clone" && id === cmd.disk_id)) return false;
    const path = `/linode/instances/${server.instanceId}/${disk ? "disks" : "configs"}/${id}`;
    try {
      type Resource = { id: number; label: string; size?: number; status?: string; kernel?: string;
        devices?: Record<string, {disk_id?: number} | null> };
      const resource = await LinodeClient.request<Resource>("GET", path, undefined, { retry: false, timeout: 5000 });
      if (resource?.id !== id || (disk && resource.status !== "ready")) return false;
      if ("label" in cmd && resource.label !== cmd.label) return false;
      if ("size_mb" in cmd && resource.size !== cmd.size_mb) return false;
      if (cmd.action === "profile.update" || cmd.action === "profile.create") {
        return resource.kernel === (cmd.kernel === "distribution" ? "linode/grub2" : "linode/latest-64bit") &&
          resource.devices?.sda?.disk_id === cmd.root_disk_id &&
          resource.devices?.sdb?.disk_id === (cmd.data_disk_id ?? cmd.swap_disk_id) &&
          resource.devices?.sdc?.disk_id === (cmd.data_disk_id ? cmd.swap_disk_id : undefined);
      }
      return !cmd.action.endsWith(".delete");
    } catch (error) {
      return cmd.action.endsWith(".delete") && (error as { code?: string })?.code === "NOT_FOUND";
    }
  };
}

async function mutate(server: StorageServer, cmd: StorageCommand) {
  let lease: VmLease | undefined;
  let retain = false;
  let submitted = false;
  let outcome: Outcome = "rejected";
  const boot = cmd.action === "profile.boot" || cmd.action === "rescue.boot";
  try {
    if (server.status !== "stopped") throw new StorageError(409, "Stop this server before making storage changes.");
    lease = await acquireVmMutation(server.id, `storage.${cmd.action}`);
    const db = await createWorkerClient();
    const {data: fresh, error} = await db.from("servers").select("id,owner_id,linode_id,provider,status,location,customer_delete_started_at")
      .eq("id", server.id).eq("owner_id", server.owner).maybeSingle();
    if (error) throw new StorageError(503, "Unable to verify the server state.");
    if (!fresh || fresh.owner_id !== server.owner || fresh.linode_id !== server.instanceId || fresh.provider !== "linode" ||
        fresh.status !== "stopped" || fresh.customer_delete_started_at || fresh.location !== server.region) {
      throw new StorageError(409, "The server changed. Refresh its status before continuing.");
    }
    const inventory = await readStorage(server);
    if (isVolumeCommand(cmd)) {
      const pending = await startVolumeChange(server, inventory, cmd, lease.token);
      retain = true;
      outcome = "accepted";
      followUp(lease, () => observeVolume(server, pending));
      return { action: cmd.action, status: "accepted" as const, volume_id: pending.row.id };
    }
    const operation = planStorageChange(inventory, cmd);
    const started = Date.now();
    submitted = true;
    const response = await submitStorageChange(server.instanceId, operation);
    retain = true;
    outcome = "accepted";
    if (cmd.action === "disk.password") {
      const diskId = cmd.disk_id;
      followUp(lease, () => observePassword(diskId, started));
    } else if (boot) followUp(lease, () => confirmBoot(server, cmd), true);
    else followUp(lease, observeLocal(server, cmd, response));
    return { action: cmd.action, status: "accepted" as const };
  } catch (e) {
    if (e instanceof VmLockError) throw new StorageError(e.status, e.message);
    if (e instanceof VolumeUnconfirmed) {
      retain = true;
      outcome = "unconfirmed";
    }
    if (e instanceof StorageError) throw e;
    const code = (e as { code?: string })?.code;
    if (code === "NOT_FOUND") throw new StorageError(404, "The selected resource is no longer available.");
    if (["INVALID", "CAPACITY", "RATE_LIMIT", "AUTH"].includes(code ?? "")) {
      throw new StorageError(409, "Request declined. Check the server state and the selected settings.");
    }
    if (submitted) {
      retain = true;
      outcome = "unconfirmed";
      if (boot && lease) followUp(lease, () => confirmBoot(server, cmd), true);
      throw new StorageError(502, "The change could not be confirmed. Check the inventory before trying again.");
    }
    throw new StorageError(503, "Storage changes are temporarily unavailable. Please try again later.");
  } finally {
    if (lease && !retain) await lease.release();
    await audit(server, cmd, outcome);
  }
}
export async function storageRequest(
  row: Record<string, unknown>, id: number, userId: string, change?: Request, query = new URLSearchParams(),
) {
  try {
    if (row.owner_id !== userId || Number(row.id) !== id) throw new StorageError(404, "Server not found.");
    if (row.provider !== "linode" || !Number.isSafeInteger(row.linode_id) || Number(row.linode_id) < 1) {
      throw new StorageError(422, "Storage management is unavailable for this server.");
    }
    if (["destroyed", "deleted", "suspended", "terminated"].includes(String(row.status))) {
      throw new StorageError(409, "Storage is unavailable in the current server state.");
    }
    const server = {
      id, owner: userId, instanceId: Number(row.linode_id), status: String(row.status),
      region: typeof row.location === "string" ? row.location : undefined,
    };
    if (!change) return { ok: true as const, status: 200, data: await readStorageDetail(server, query) };
    if (change.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      throw new StorageError(400, "Send the storage action as JSON.");
    }
    const parsed = storageCommand.safeParse(await change.json().catch(() => null));
    if (!parsed.success) throw new StorageError(400, "Check the storage action, its fields and confirmation.");
    const data = await mutate(server, parsed.data);
    return { ok: true as const, status: 202, data };
  } catch (e) {
    const error = e instanceof StorageError ? e : new StorageError(502, "Storage information is temporarily unavailable.");
    return { ok: false as const, status: error.status, message: error.message };
  }
}
