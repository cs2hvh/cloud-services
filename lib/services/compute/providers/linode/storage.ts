import { z } from "zod";
import { LinodeClient } from "@/lib/services/linode/client";
import { loadLedger, verifiedVolume, volumeSummary, type VolumeLedger } from "./storage-ledger";

// Only instance-scoped collections are read. Never use the account's /volumes,
// /images, tags, profile comments or raw networking objects in a customer DTO.
const id = z.number().int().positive().safe();
const text = z.string().min(1).max(255);
const parent = { id, linode_id: id.optional(), label: text };
const diskSchema = z.object({
  ...parent, size: id, filesystem: text, status: text,
  disk_encryption: z.enum(["enabled", "disabled"]).nullish(),
});
const profileSchema = z.object({
  ...parent, kernel: text.nullish(), root_device: text.nullish(),
  devices: z.record(z.unknown()), interfaces: z.array(z.unknown()).nullish(),
  run_level: text.nullish(), virt_mode: text.nullish(), memory_limit: z.number().int().nonnegative().nullish(),
  helpers: z.object({ network: z.boolean().optional(), distro: z.boolean().optional() }).nullish(),
});
const instanceSchema = z.object({
  id, status: text, specs: z.object({ disk: id }), region: text,
  tags: z.array(z.string()).optional(), interface_generation: z.string().optional(),
});
const deviceSchema = z.object({ disk_id: id.nullish(), volume_id: id.nullish() }).strict();
const publicInterface = z.object({
  purpose: z.literal("public"), subnet_id: z.null().optional(), vpc_id: z.null().optional(),
});

export class StorageError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

const unavailable = () => new StorageError(502, "Storage inventory is incomplete. Refresh and try again.");

function hasAnotherOwner(tags: string[] | undefined, userId: string) {
  return tags?.some(tag => /^owner:/i.test(tag) && tag !== `owner:${userId}`);
}

function displayLabel(label: string) {
  return label.replace(/\blinode\b/gi, "Server").replace(/\bakamai\b/gi, "Cloud");
}

function kernelLabel(kernel?: string | null) {
  switch (kernel) {
    case "linode/grub2": return "GRUB 2";
    case "linode/latest-64bit": return "Latest 64-bit";
    case "linode/direct-disk": return "Direct disk";
    default: return kernel ? "Other kernel" : null;
  }
}

type Device = {
  slot: string;
  kind: "disk" | "volume" | "unavailable";
  disk_id?: number;
  volume_label?: string;
  volume_id?: string;
};

function scopedRows<T extends { id: number; linode_id?: number }>(
  schema: z.ZodType<T>, rows: unknown[], instanceId: number,
) {
  const result = z.array(schema).safeParse(rows);
  if (!result.success || result.data.some(row => row.linode_id != null && row.linode_id !== instanceId) ||
    new Set(result.data.map(row => row.id)).size !== result.data.length) throw unavailable();
  return result.data;
}

export type StorageServer = {
  id: number;
  owner: string;
  instanceId: number;
  status: string;
  region?: string;
};

export function mapStorage(
  server: StorageServer, raw: unknown, disksRaw: unknown[], profilesRaw: unknown[], volumesRaw: unknown[] | null,
  ledger: VolumeLedger | null = null,
) {
  const parsed = instanceSchema.safeParse(raw);
  if (!parsed.success) throw unavailable();
  const instance = parsed.data;
  if (instance.id !== server.instanceId || hasAnotherOwner(instance.tags, server.owner) ||
      (server.region && server.region !== instance.region)) {
    throw new StorageError(409, "Server assignment could not be confirmed. Contact support.");
  }
  const disks = scopedRows(diskSchema, disksRaw, instance.id);
  const profiles = scopedRows(profileSchema, profilesRaw, instance.id);
  const allocated = disks.reduce((sum, disk) => sum + disk.size, 0);
  const free = instance.specs.disk - allocated;
  if (!Number.isSafeInteger(free) || free < 0) throw unavailable();

  const volumes = new Map<number, { id: string; label: string; size_gb: number; status: string }>();
  const attached = new Set<string>();
  let volumesComplete = volumesRaw !== null;
  for (const rawVolume of volumesRaw ?? []) {
    const entry = ledger?.rows.find(row => row.provider_volume_id === (rawVolume as { id?: unknown })?.id &&
      row.owner_id === server.owner && row.server_id === server.id && row.region === instance.region && row.state === "attached");
    const v = entry && verifiedVolume(entry, rawVolume);
    if (!v || !entry || v.linode_id !== instance.id || volumes.has(v.id)) {
      volumesComplete = false;
      continue;
    }
    attached.add(entry.id);
    volumes.set(v.id, {
      id: entry.id, label: entry.label, size_gb: entry.size_gb,
      status: ["active", "creating", "resizing", "key_rotating"].includes(v.status) ? v.status : "unknown",
    });
  }

  const referenced = new Set<number>();
  const systemDisks = new Set<number>();
  let mappingComplete = true;
  const legacy = instance.interface_generation === "legacy_config";
  const mapped = profiles.map(profile => {
    const devices: Device[] = [];
    // Never carry over VPCs, VLANs, block volumes, or unresolved device mappings
    // into a new profile, nor allow activating them through a profile ID.
    let localOnly = true;
    let verifiedDevices = true;
    for (const [slot, value] of Object.entries(profile.devices)) {
      if (value == null) continue;
      const device = deviceSchema.safeParse(value);
      if (!/^sd[a-h]$/.test(slot) || !device.success || (device.data.disk_id && device.data.volume_id)) {
        mappingComplete = localOnly = verifiedDevices = false;
        continue;
      }
      const { disk_id, volume_id } = device.data;
      if (disk_id == null && volume_id == null && ("disk_id" in device.data || "volume_id" in device.data)) continue;
      if (disk_id && disks.some(d => d.id === disk_id)) {
        referenced.add(disk_id);
        devices.push({ slot, kind: "disk", disk_id });
      } else if (volume_id) {
        localOnly = false;
        const volume = volumes.get(volume_id);
        if (volume?.status !== "active") verifiedDevices = false;
        devices.push(volume ? { slot, kind: "volume", volume_label: volume.label, volume_id: volume.id } : { slot, kind: "unavailable" });
      } else {
        mappingComplete = localOnly = verifiedDevices = false;
        devices.push({ slot, kind: "unavailable" });
      }
    }
    const root = /^\/dev\/sd[a-h]$/.test(profile.root_device ?? "") ? profile.root_device : null;
    const rootId = devices.find(device => `/dev/${device.slot}` === root)?.disk_id;
    const rootDisk = disks.find(d => d.id === rootId);
    if (rootDisk) systemDisks.add(rootDisk.id);
    const publicOnly = legacy && Array.isArray(profile.interfaces) && profile.interfaces.length <= 1 &&
      profile.interfaces.every(entry => publicInterface.safeParse(entry).success);
    const editable = publicOnly && localOnly;
    const bootable = publicOnly && verifiedDevices && !!rootDisk && ["ext3", "ext4"].includes(rootDisk.filesystem) &&
      ["linode/grub2", "linode/latest-64bit"].includes(profile.kernel ?? "") && profile.run_level === "default";
    return {
      id: profile.id, label: displayLabel(profile.label), root_device: root ?? null,
      kernel: kernelLabel(profile.kernel), devices, editable, bootable,
      memory_limit_mb: profile.memory_limit || null,
      network_helper: profile.helpers?.network ?? null,
      can_attach: bootable && volumesComplete && devices.length < (profile.virt_mode === "paravirt" ? 8 : 4),
      can_update: editable && bootable && root === "/dev/sda" && devices.every(d => {
        const fs = disks.find(disk => disk.id === d.disk_id)?.filesystem;
        return d.slot === "sda" || (d.slot === "sdb" && ["ext3", "ext4", "swap", "raw"].includes(fs ?? "")) ||
          (d.slot === "sdc" && fs === "swap" && devices.some(dev => dev.slot === "sdb" &&
            disks.find(disk => disk.id === dev.disk_id)?.filesystem !== "swap"));
      }),
    };
  });

  const instanceState = instance.status === "offline" ? "stopped" : instance.status === "running" ? "running" : "busy";
  const readOnly = server.status !== "stopped" || instanceState !== "stopped"
    ? "Stop the server and wait for shutdown to finish before making changes."
    : !instance.tags?.includes(`owner:${server.owner}`)
      ? "Server ownership could not be verified for changes. Contact support."
      : disks.some(d => d.status !== "ready")
        ? "Wait for the current disk operation to finish."
        : null;
  return {
    observed_at: new Date().toISOString(), state: instanceState, read_only_reason: readOnly,
    block_storage: volumeSummary(ledger, server, instance.region, attached),
    // Recovery gets a public IP with legacy profiles. New-style interfaces
    // retain their existing network configuration. Never guess which applies.
    rescue_network: legacy ? "public" as const : instance.interface_generation === "linode" ? "existing" as const : null,
    capacity_mb: instance.specs.disk, allocated_mb: allocated, unallocated_mb: free,
    can_create_profile: legacy && mapped.length > 0 && mapped.every(profile => profile.editable) &&
      disks.some(d => ["ext3", "ext4"].includes(d.filesystem)),
    disks: disks.map(d => ({
      id: d.id, label: displayLabel(d.label), size_mb: d.size,
      filesystem: ["ext2", "ext3", "ext4", "raw", "swap", "initrd"].includes(d.filesystem) ? d.filesystem : "other",
      status: ["ready", "not ready", "deleting"].includes(d.status) ? d.status : "unknown",
      encrypted: d.disk_encryption ? d.disk_encryption === "enabled" : null,
      can_delete: mappingComplete && !referenced.has(d.id) && disks.length > 1,
      can_grow: ["ext3", "ext4"].includes(d.filesystem) && free > 0,
      can_clone: disks.length < 50 && free >= d.size,
      can_reset_password: d.status === "ready" && systemDisks.has(d.id) && ["ext3", "ext4"].includes(d.filesystem),
    })),
    profiles: mapped.map(profile => ({
      ...profile, can_delete: profile.editable && mapped.some(other => other.id !== profile.id && other.bootable),
    })),
    volumes: [...volumes.values()], volumes_complete: volumesComplete,
  };
}

export type StorageInventory = ReturnType<typeof mapStorage>;

// A partial device inventory is unsafe for deletion. Verify the reported
// collection length instead of treating missing or truncated data as empty.
async function collection(path: string) {
  const data: unknown[] = [];
  for (let page = 1; page <= 10; page++) {
    const result = await LinodeClient.request<{ data: unknown[]; page: number; pages: number; results: number }>(
      "GET", `${path}?page=${page}&page_size=100`, undefined, { timeout: 6000, retry: false },
    );
    if (!Array.isArray(result?.data) || result.page !== page || !Number.isSafeInteger(result.pages) ||
      (result.pages < page && !(page === 1 && result.pages === 0 && !result.data.length))) throw unavailable();
    data.push(...result.data);
    if (result.pages <= page) {
      if (result.results !== data.length) throw unavailable();
      return data;
    }
  }
  throw unavailable();
}

export async function readStorage(server: StorageServer) {
  const path = `/linode/instances/${server.instanceId}`;
  const [instance, disks, profiles, volumes] = await Promise.all([
    LinodeClient.request<unknown>("GET", path, undefined, { timeout: 6000, retry: false }),
    collection(`${path}/disks`),
    collection(`${path}/configs`),
    collection(`${path}/volumes`).catch(() => null),
  ]);
  const region = instanceSchema.parse(instance).region;
  const ledger = await loadLedger(server, region);
  return mapStorage(server, instance, disks, profiles, volumes, ledger);
}

export async function readStorageDetail(server: StorageServer, query: URLSearchParams) {
  const entries = [...query.entries()];
  if (!entries.length) return readStorage(server);
  if (entries.length !== 1) throw new StorageError(400, "Choose one disk, profile or volume list.");
  const [kind, rawId] = entries[0];
  if (kind === "view" && rawId === "volumes") {
    const data = (await readStorage(server)).block_storage;
    if (!data) throw new StorageError(503, "Volume allocation is unavailable.");
    return data;
  }
  const target = Number(rawId);
  if (!["disk_id", "profile_id"].includes(kind) || !/^[1-9]\d*$/.test(rawId) || !Number.isSafeInteger(target)) {
    throw new StorageError(400, "Invalid disk or boot profile ID.");
  }
  // Resolve from the same complete VM inventory so detail responses include
  // verified assignments and never permit arbitrary account-level reads.
  const view = await readStorage(server);
  const resource = kind === "disk_id" ? "disks" : "configs";
  const selected = kind === "disk_id" ? view.disks : view.profiles;
  if (!selected.some(row => row.id === target)) throw new StorageError(404, "Resource not found on this server.");
  const detail = await LinodeClient.request<{id: number; linode_id?: number; created?: string; updated?: string}>(
    "GET", `/linode/instances/${server.instanceId}/${resource}/${target}`, undefined, { retry: false, timeout: 6000 },
  );
  if (detail?.id !== target || (detail.linode_id != null && detail.linode_id !== server.instanceId)) throw unavailable();
  const iso = (value?: string) => {
    if (!value) return null;
    const timestamp = Date.parse(/(Z|[+-]\d\d:\d\d)$/.test(value) ? value : value + "Z");
    return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
  };
  const dates = { created_at: iso(detail.created), updated_at: iso(detail.updated) };
  if (kind === "disk_id") {
    const disk = view.disks.find(d => d.id === target);
    if (!disk) throw new StorageError(404, "Disk not found.");
    const profiles = view.profiles.filter(p => p.devices.some(device => device.disk_id === disk.id))
      .map(({ id, label }) => ({ id, label }));
    return { disk, profiles, ...dates };
  }
  const profile = view.profiles.find(p => p.id === target);
  if (!profile) throw new StorageError(404, "Boot profile not found.");
  return { profile, disks: view.disks.filter(d => profile.devices.some(device => device.disk_id === d.id)), ...dates };
}
