import { z } from "zod";
import { LinodeClient } from "@/lib/services/linode/client";
import { StorageError, type StorageInventory } from "./storage";

const positive = z.number().int().positive().safe();
const label = z.string().trim().min(1).max(48).regex(/^[\p{L}\p{N} ._()+-]+$/u);
const confirm = z.literal(true);
const expected_label = z.string().min(1).max(255);
const profileDisks = {
  root_disk_id: positive, data_disk_id: positive.optional(), swap_disk_id: positive.optional(),
  kernel: z.enum(["distribution", "latest"]), confirm,
};

export const storageCommand = z.discriminatedUnion("action", [
  z.object({ action: z.literal("disk.create"), label, size_mb: positive, confirm }).strict(),
  z.object({ action: z.literal("disk.rename"), disk_id: positive, label, confirm }).strict(),
  z.object({ action: z.literal("disk.clone"), disk_id: positive, confirm }).strict(),
  z.object({ action: z.literal("disk.grow"), disk_id: positive, size_mb: positive, confirm }).strict(),
  z.object({ action: z.literal("disk.delete"), disk_id: positive, expected_label, confirm }).strict(),
  z.object({
    action: z.literal("disk.password"), disk_id: positive, confirm,
    password: z.string().min(11).max(128).regex(/^(?=.*[A-Za-z])(?=.*\d)(?=.*[^A-Za-z0-9\s])[^\r\n]+$/),
  }).strict(),
  z.object({ action: z.literal("profile.create"), label, ...profileDisks }).strict(),
  z.object({ action: z.literal("profile.update"), profile_id: positive, expected_label, ...profileDisks }).strict(),
  z.object({
    action: z.literal("volume.create"), label: z.string().trim().min(1).max(32).regex(/^[A-Za-z0-9][A-Za-z0-9 _.-]*$/),
    size_gb: positive.min(10).max(16384), platform_funded: z.literal(true), confirm,
  }).strict(),
  z.object({ action: z.literal("volume.attach"), volume_id: z.string().uuid(), profile_id: positive, confirm }).strict(),
  z.object({ action: z.literal("volume.detach"), volume_id: z.string().uuid(), expected_label, confirm }).strict(),
  z.object({ action: z.literal("volume.delete"), volume_id: z.string().uuid(), expected_label, confirm }).strict(),
  z.object({ action: z.literal("profile.rename"), profile_id: positive, label, confirm }).strict(),
  z.object({ action: z.literal("profile.delete"), profile_id: positive, expected_label, confirm }).strict(),
  z.object({ action: z.literal("profile.boot"), profile_id: positive, confirm }).strict(),
  z.object({
    action: z.literal("rescue.boot"),
    disk_ids: z.array(positive).min(1).max(7).describe("Unique local disk IDs, assigned in order from /dev/sda through /dev/sdg."),
    confirm,
    console_acknowledged: z.literal(true).describe("Console access is required to verify Finnix. SSH is initially disabled. Stop rescue and boot a normal profile to return."),
  }).strict(),
]);

export type StorageCommand = z.infer<typeof storageCommand>;
export type StorageAction = StorageCommand["action"];
export type VolumeCommand = Extract<StorageCommand, { action: `volume.${string}` }>;
export type LocalCommand = Exclude<StorageCommand, VolumeCommand>;
export function isVolumeCommand(cmd: StorageCommand): cmd is VolumeCommand {
  return cmd.action.startsWith("volume.");
}

type Operation = {
  method: "PUT" | "POST" | "DELETE";
  path: string;
  body?: Record<string, unknown>;
};

function check(allowed: boolean, message: string): asserts allowed {
  if (!allowed) throw new StorageError(409, message);
}

// Rebuild the provider payload from the fresh, scoped inventory. Never pass
// caller-provided device maps, kernel IDs, image IDs or interface objects.
export function planStorageChange(view: StorageInventory, cmd: LocalCommand): Operation {
  if (view.read_only_reason) throw new StorageError(409, view.read_only_reason);
  const diskById = (id: number) => {
    const disk = view.disks.find(d => d.id === id);
    if (!disk) throw new StorageError(404, "This disk is unavailable on this server.");
    return disk;
  };
  const profileById = (id: number) => {
    const profile = view.profiles.find(p => p.id === id);
    if (!profile) throw new StorageError(404, "This boot profile is unavailable on this server.");
    check(profile.editable, "This profile has a device or network configuration that requires support.");
    return profile;
  };
  if ("label" in cmd) {
    const existing = cmd.action.startsWith("disk.") ? view.disks : view.profiles;
    check(!existing.some(item => item.label.toLowerCase() === cmd.label.toLowerCase()), "Choose a different label.");
  }
  switch (cmd.action) {
    case "disk.create":
      check(view.disks.length < 50 && cmd.size_mb <= view.unallocated_mb, "Insufficient unallocated space or disk limit reached.");
      return { method: "POST", path: "/disks", body: { label: cmd.label, size: cmd.size_mb } };
    case "disk.rename":
      return { method: "PUT", path: `/disks/${diskById(cmd.disk_id).id}`, body: { label: cmd.label } };
    case "disk.clone": {
      const disk = diskById(cmd.disk_id);
      check(disk.can_clone, "Cloning requires another disk slot and enough unallocated space for a full copy.");
      return { method: "POST", path: `/disks/${disk.id}/clone`, body: {} };
    }
    case "disk.grow": {
      const disk = diskById(cmd.disk_id);
      check(disk.can_grow && cmd.size_mb > disk.size_mb && cmd.size_mb - disk.size_mb <= view.unallocated_mb,
        "Choose a larger supported size within the remaining space.");
      return { method: "POST", path: `/disks/${disk.id}/resize`, body: { size: cmd.size_mb } };
    }
    case "disk.delete": {
      const disk = diskById(cmd.disk_id);
      check(disk.can_delete && disk.label === cmd.expected_label,
        "Only an unassigned disk with a matching label can be deleted. Refresh to verify its assignments.");
      return { method: "DELETE", path: `/disks/${disk.id}` };
    }
    case "disk.password": {
      const disk = diskById(cmd.disk_id);
      check(disk.can_reset_password, "Choose a ready ext3 or ext4 system disk assigned to this server.");
      return { method: "POST", path: `/disks/${disk.id}/password`, body: { password: cmd.password } };
    }
    case "profile.create":
    case "profile.update": {
      if (cmd.action === "profile.create") {
        check(view.can_create_profile, "This server does not support creating a local boot profile here.");
      } else {
        const old = profileById(cmd.profile_id);
        check(old.can_update && old.label === cmd.expected_label, "Refresh to verify the profile before changing devices.");
      }
      const root = diskById(cmd.root_disk_id);
      check(["ext3", "ext4"].includes(root.filesystem), "Choose an ext3 or ext4 system disk.");
      const devices: Record<string, { disk_id: number }> = { sda: { disk_id: root.id } };
      if (cmd.data_disk_id !== undefined) {
        const data = diskById(cmd.data_disk_id);
        check(data.id !== root.id && ["ext3", "ext4", "raw"].includes(data.filesystem), "Choose a separate data disk.");
        devices.sdb = { disk_id: data.id };
      }
      if (cmd.swap_disk_id !== undefined) {
        const swap = diskById(cmd.swap_disk_id);
        check(swap.filesystem === "swap", "Choose a swap disk.");
        devices[devices.sdb ? "sdc" : "sdb"] = { disk_id: swap.id };
      }
      const kernel = cmd.kernel === "distribution" ? "linode/grub2" : "linode/latest-64bit";
      if (cmd.action === "profile.update") {
        return {
          method: "PUT", path: `/configs/${cmd.profile_id}`,
          body: { devices: { sdb: null, sdc: null, ...devices }, kernel, root_device: "/dev/sda" },
        };
      }
      return { method: "POST", path: "/configs",
        body: { label: cmd.label, devices, root_device: "/dev/sda", kernel, interfaces: [{ purpose: "public" }] } };
    }
    case "profile.rename":
      return { method: "PUT", path: `/configs/${profileById(cmd.profile_id).id}`, body: { label: cmd.label } };
    case "profile.delete": {
      const profile = profileById(cmd.profile_id);
      check(profile.can_delete && profile.label === cmd.expected_label,
        "Verify the profile label and keep a second supported boot profile.");
      return { method: "DELETE", path: `/configs/${profile.id}` };
    }
    case "profile.boot": {
      const profile = view.profiles.find(p => p.id === cmd.profile_id);
      if (!profile) throw new StorageError(404, "This boot profile is unavailable on this server.");
      check(profile.bootable, "This profile requires a supported system disk and kernel.");
      return { method: "POST", path: "/boot", body: { config_id: profile.id } };
    }
    case "rescue.boot": {
      check(view.state === "stopped" && !!view.rescue_network, "A stopped server with verified network settings is required.");
      check(new Set(cmd.disk_ids).size === cmd.disk_ids.length, "Choose each recovery disk only once.");
      // Finnix owns sdh. Ignore neither unknown IDs nor invalid mappings:
      // every disk must be present on this VM before any request is sent.
      const slots = ["sda", "sdb", "sdc", "sdd", "sde", "sdf", "sdg"];
      const devices: Record<string, { disk_id: number }> = {};
      for (const [index, diskId] of cmd.disk_ids.entries()) {
        const disk = diskById(diskId);
        check(disk.status === "ready", "Wait for every selected disk to be ready.");
        devices[slots[index]] = { disk_id: disk.id };
      }
      return { method: "POST", path: "/rescue", body: { devices } };
    }
  }
}

export async function submitStorageChange(instanceId: number, operation: Operation) {
  // A second dispatch could create another disk after a lost response.
  return LinodeClient.request<unknown>(
    operation.method, `/linode/instances/${instanceId}${operation.path}`, operation.body,
    { timeout: 12_000, retry: false },
  );
}
