import { z } from "zod";
import { createWorkerClient } from "@/lib/supabase/server";
import type { StorageServer } from "./storage";

const integer = z.number().int().safe().positive();
export const volumeColumns = "id,server_id,owner_id,region,provider_volume_id,label,size_gb,state,pending_action,target_profile_id,lease_token";
export const volumeRowSchema = z.object({
  id: z.string().uuid(), server_id: integer.nullable(), owner_id: z.string(), region: z.string(),
  provider_volume_id: integer.nullable(), label: z.string(), size_gb: integer,
  state: z.enum(["creating", "detached", "attaching", "attached", "detaching", "deleting", "deleted", "review", "failed"]),
  pending_action: z.enum(["create", "attach", "detach", "delete"]).nullish(),
  target_profile_id: integer.nullish(),
  lease_token: z.string().uuid().nullish(),
});
export type VolumeRow = z.infer<typeof volumeRowSchema>;
export type VolumeLedger = {
  rows: VolumeRow[];
  funded: boolean;
  max_gb: number;
  max_volumes: number;
};

// A missing migration or a failed read disables volume operations; local
// disks and profiles remain available. Never query the provider account list.
export async function loadLedger(server: StorageServer, region: string): Promise<VolumeLedger | null> {
  try {
    const db = await createWorkerClient();
    const [limit, volumes] = await Promise.all([
      db.from("compute_volume_allowances").select("platform_funded,max_volumes,max_gb")
        .eq("owner_id", server.owner).eq("region", region).maybeSingle(),
      db.from("compute_volumes").select(volumeColumns)
        .eq("owner_id", server.owner).eq("region", region).neq("state", "failed").neq("state", "deleted").order("created_at"),
    ]);
    if (limit.error || volumes.error) return null;
    const rows = z.array(volumeRowSchema).parse(volumes.data).filter(row => row.state !== "failed" && row.state !== "deleted");
    if (rows.some(r => r.owner_id !== server.owner || r.region !== region)) return null;
    const max = limit.data;
    const funded = max?.platform_funded === true && Number.isSafeInteger(max.max_volumes) && max.max_volumes > 0 &&
      Number.isSafeInteger(max.max_gb) && max.max_gb >= 10;
    return { rows, funded, max_gb: funded ? max!.max_gb : 0, max_volumes: funded ? max!.max_volumes : 0 };
  } catch {
    return null;
  }
}

export function providerLabel(id: string) {
  return `vol-${id.replaceAll("-", "").slice(0, 28)}`;
}

// Never confer ownership through a tag alone. The UUID and provider identity
// are assigned at reservation/creation and never supplied by an attach caller.
export function verifiedVolume(row: VolumeRow, raw: unknown, initial = false) {
  const result = z.object({
    id: integer, region: z.string(), size: integer, label: z.string(),
    linode_id: integer.nullable(), tags: z.array(z.string()), status: z.string(),
    locks: z.array(z.string()).optional(), shared: z.boolean().optional(),
  }).safeParse(raw);
  if (!result.success) return null;
  const v = result.data;
  if (!initial && v.id !== row.provider_volume_id) return null;
  if (v.region !== row.region || v.size !== row.size_gb || v.label !== providerLabel(row.id)) return null;
  const owner = `owner:${row.owner_id}`;
  const marker = `volume:${row.id}`;
  if (!v.tags.includes(owner) || !v.tags.includes(marker) ||
    v.tags.some(tag => /^(owner|volume):/i.test(tag) && tag !== owner && tag !== marker)) return null;
  return v;
}

export function volumeSummary(ledger: VolumeLedger | null, server: StorageServer, region: string, attached: Set<string>) {
  if (!ledger) return null;
  const allocated = ledger.rows.reduce((total, row) => total + row.size_gb, 0);
  return {
    region, platform_funded: ledger.funded, max_gb: ledger.max_gb, max_volumes: ledger.max_volumes,
    allocated_gb: allocated, available_gb: Math.max(0, ledger.max_gb - allocated),
    available_slots: Math.max(0, ledger.max_volumes - ledger.rows.length),
    items: ledger.rows.map(row => ({
      id: row.id, label: row.label, size_gb: row.size_gb,
      state: row.server_id && row.server_id !== server.id ? "other_server" as const
        : row.state === "attached" && !attached.has(row.id) ? "review" as const : row.state,
    })),
  };
}
