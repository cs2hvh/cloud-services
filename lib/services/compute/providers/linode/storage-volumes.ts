import { LinodeClient } from "@/lib/services/linode/client";
import { createWorkerClient } from "@/lib/supabase/server";
import type { VolumeCommand } from "./storage-actions";
import { StorageError, type StorageInventory, type StorageServer } from "./storage";
import { loadLedger, providerLabel, verifiedVolume, type VolumeRow } from "./storage-ledger";

export class VolumeUnconfirmed extends StorageError {
  constructor() {
    super(502, "Volume status is unconfirmed. The reservation remains in place. Check the inventory or contact support before retrying.");
  }
}

type Pending = { row: VolumeRow };
const unavailable = () => new StorageError(503, "The volume allowance could not be verified.");
const conflict = () => new StorageError(409, "Volume ownership, assignment or availability could not be confirmed.");
const opts = { retry: false, timeout: 12_000 };

type Intent = Pick<VolumeRow, "lease_token" | "pending_action" | "target_profile_id">;
async function transition(row: VolumeRow, state: VolumeRow["state"], serverId: number | null,
  providerId = row.provider_volume_id, intent?: Intent) {
  const db = await createWorkerClient();
  const pending = ["creating", "attaching", "detaching", "deleting", "review"].includes(state);
  const changes = {
    state, server_id: serverId, provider_volume_id: providerId, updated_at: new Date().toISOString(),
    pending_action: pending ? (intent ?? row).pending_action : null,
    target_profile_id: pending ? (intent ?? row).target_profile_id ?? null : null,
    lease_token: pending ? (intent ?? row).lease_token : null, last_checked_at: null,
  };
  let query = db.from("compute_volumes").update(changes)
    .eq("id", row.id).eq("owner_id", row.owner_id).eq("region", row.region).eq("state", row.state)
    .eq("label", row.label).eq("size_gb", row.size_gb);
  query = row.lease_token ? query.eq("lease_token", row.lease_token) : query.is("lease_token", null);
  query = row.server_id === null ? query.is("server_id", null) : query.eq("server_id", row.server_id);
  query = row.provider_volume_id === null ? query.is("provider_volume_id", null) : query.eq("provider_volume_id", row.provider_volume_id);
  const { data, error } = await query.select("id").maybeSingle();
  if (error || !data) throw conflict();
  return { ...row, ...changes };
}

async function reserve(server: StorageServer, region: string, cmd: Extract<VolumeCommand, { action: "volume.create" }>, token: string) {
  const db = await createWorkerClient();
  const { data, error } = await db.rpc("reserve_compute_volume", {
    p_server_id: server.id, p_owner_id: server.owner, p_instance_id: server.instanceId,
    p_region: region, p_label: cmd.label, p_size_gb: cmd.size_gb, p_token: token,
  });
  if (error) throw unavailable();
  if (!data || typeof data !== "string") {
    throw new StorageError(409, "Check the funded allowance, remaining capacity, server state and volume label.");
  }
  return {
    id: data, owner_id: server.owner, region, label: cmd.label, server_id: server.id,
    size_gb: cmd.size_gb, provider_volume_id: null, state: "creating" as const,
    pending_action: "create" as const, lease_token: token,
  };
}

async function inspect(row: VolumeRow) {
  if (!row.provider_volume_id) throw conflict();
  const raw = await LinodeClient.request("GET", `/volumes/${row.provider_volume_id}`, undefined, opts);
  return verifiedVolume(row, raw);
}

export async function startVolumeChange(server: StorageServer, view: StorageInventory, cmd: VolumeCommand, token: string): Promise<Pending> {
  if (view.read_only_reason || view.state !== "stopped") throw conflict();
  const storage = view.block_storage;
  if (!storage || storage.region !== server.region) throw unavailable();
  let row: VolumeRow;
  let url: string;
  let body: Record<string, unknown> | undefined;

  if (cmd.action === "volume.create") {
    if (!storage.platform_funded || storage.available_slots < 1 || storage.available_gb < cmd.size_gb) {
      throw new StorageError(409, "A platform-funded allowance with sufficient capacity is required.");
    }
    // Only the successful reservation RPC authorizes this paid provider call.
    row = await reserve(server, storage.region, cmd, token);
    url = "/volumes";
    body = {
      label: providerLabel(row.id), region: storage.region, size: row.size_gb,
      tags: ["panel", `owner:${server.owner}`, `volume:${row.id}`],
    };
  } else {
    const ledger = await loadLedger(server, storage.region);
    const current = ledger?.rows.find(v => v.id === cmd.volume_id);
    if (!current || current.owner_id !== server.owner || !current.provider_volume_id) {
      throw new StorageError(404, "Volume not found in this region.");
    }
    const attach = cmd.action === "volume.attach";
    const remove = cmd.action === "volume.delete";
    if (remove) {
      if (!view.volumes_complete || view.volumes.some(volume => volume.id === current.id) ||
          current.state !== "detached" || current.server_id !== null ||
          current.label !== cmd.expected_label || current.pending_action || current.lease_token) throw conflict();
    } else if (attach) {
      if (current.state !== "detached" || current.server_id !== null ||
        !view.profiles.some(profile => profile.id === cmd.profile_id && profile.can_attach)) throw conflict();
    } else {
      if (current.state !== "attached" || current.server_id !== server.id || current.label !== cmd.expected_label ||
        !view.volumes.some(v => v.id === current.id) || !view.volumes_complete) throw conflict();
      // A volume used as the root of any profile cannot be safely detached.
      if (view.profiles.some(p => p.devices.some(d => d.volume_id === current.id &&
        (!p.root_device || p.root_device === `/dev/${d.slot}`)))) throw conflict();
    }
    const actual = await inspect(current);
    if (!actual || actual.status !== "active" || actual.shared ||
        actual.linode_id !== (attach || remove ? null : server.instanceId)) throw conflict();
    if (remove && (!actual.tags.includes("panel") || actual.tags.length !== 3 || actual.locks?.length)) throw conflict();
    // CAS also serializes simultaneous attaches from different owned servers.
    row = await transition(current, remove ? "deleting" : attach ? "attaching" : "detaching", server.id,
      current.provider_volume_id, {
        pending_action: remove ? "delete" : attach ? "attach" : "detach",
        lease_token: token, target_profile_id: attach ? cmd.profile_id : null,
      });
    url = `/volumes/${row.provider_volume_id}${remove ? "" : attach ? "/attach" : "/detach"}`;
    body = remove ? undefined : attach ? { linode_id: server.instanceId, config_id: cmd.profile_id } : {};
  }

  let reply: unknown;
  try {
    reply = await LinodeClient.request(cmd.action === "volume.delete" ? "DELETE" : "POST", url, body, opts);
  } catch (error) {
    const status = (error as { status?: number })?.status;
    if (status && [400, 401, 403, 404, 409, 422, 429].includes(status) && !(status === 404 && row.state === "deleting")) {
      const previous = row.state === "creating" ? "failed" : row.state === "detaching" ? "attached" : "detached";
      try {
        await transition(row, previous, previous === "attached" ? server.id : null);
      } catch { throw new VolumeUnconfirmed(); }
      throw new StorageError(409, "Volume request declined. Check the region, capacity and attachment settings.");
    }
    await transition(row, "review", server.id).catch(() => {});
    throw new VolumeUnconfirmed();
  }

  if (cmd.action === "volume.create") {
    const created = verifiedVolume(row, reply, true);
    if (!created || created.linode_id !== null) {
      await transition(row, "review", server.id).catch(() => {});
      throw new VolumeUnconfirmed();
    }
    try {
      row = await transition(row, "creating", server.id, created.id);
    } catch { throw new VolumeUnconfirmed(); }
  }
  return { row };
}

// A create may have succeeded without returning its ID. Only accept a complete,
// exact, single match for our generated label. No unfiltered account inventory.
async function matchingVolumes(row: VolumeRow) {
  const page = await LinodeClient.request<{ data: unknown[]; page: number; pages: number; results: number }>(
    "GET", "/volumes", undefined, { ...opts, headers: { "X-Filter": JSON.stringify({ label: providerLabel(row.id) }) } },
  );
  if (page?.page !== 1 || ![0, 1].includes(page.pages) || !Array.isArray(page.data) ||
      page.results !== page.data.length || page.results > 1) throw conflict();
  return page.data;
}

async function confirmAbsence(row: VolumeRow) {
  if (!row.provider_volume_id) return false;
  try {
    // A successful response, even a malformed or unexpected one, is NOT absence.
    await inspect(row);
    return false;
  } catch (error) {
    const e = error as { status?: number; code?: string };
    if (e?.code !== "NOT_FOUND" || e.status !== 404) return false;
  }
  // A timeout, lost permissions, a truncated list, or any remaining object
  // with the generated label must keep the reservation in place.
  return (await matchingVolumes(row)).length === 0;
}

// Also used by the scheduled observer. Provider access in this function and
// all of its callees is GET-only. Never retry a customer mutation here.
export async function observeVolume(server: StorageServer, { row }: Pending) {
  if (row.server_id !== server.id || row.owner_id !== server.owner || row.region !== server.region ||
      !row.lease_token || !row.pending_action) return false;
  const action = row.pending_action;
  if (action === "delete") {
    if (!["deleting", "review"].includes(row.state) || !await confirmAbsence(row)) return false;
    await transition(row, "deleted", null);
    return true;
  }
  if (!row.provider_volume_id) {
    if (action !== "create" || !["creating", "review"].includes(row.state)) return false;
    const [candidate] = await matchingVolumes(row);
    const found = verifiedVolume(row, candidate, true);
    if (!found || found.linode_id !== null || found.shared || !found.tags.includes("panel")) return false;
    // Do not persist a recovered ID until the independent ID lookup agrees.
    const confirmed = await inspect({ ...row, provider_volume_id: found.id });
    if (!confirmed || confirmed.status !== "active" || confirmed.linode_id !== null ||
        confirmed.shared || !confirmed.tags.includes("panel")) return false;
    await transition(row, "detached", null, found.id);
    return true;
  }
  const actual = await inspect(row);
  const attaching = action === "attach";
  if (!actual || actual.shared || actual.status !== "active" || actual.linode_id !== (attaching ? server.instanceId : null)) return false;
  if (attaching) {
    const profile = row.target_profile_id;
    if (!profile || !Number.isSafeInteger(profile) || profile < 1) return false;
    const config = await LinodeClient.request<{ id: number; devices: Record<string, {volume_id?: number} | null> }>(
      "GET", `/linode/instances/${server.instanceId}/configs/${profile}`, undefined, opts,
    );
    if (config?.id !== profile || !Object.values(config.devices ?? {}).some(device => device?.volume_id === actual.id)) return false;
  }
  await transition(row, attaching ? "attached" : "detached", attaching ? server.id : null);
  return true;
}
