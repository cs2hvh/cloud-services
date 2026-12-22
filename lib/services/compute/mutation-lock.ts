import { randomUUID } from "node:crypto";
import { createWorkerClient } from "@/lib/supabase/server";
import type { SupabaseClient } from "@supabase/supabase-js";

export interface VmLease {
  token: string;
  release: () => Promise<void>;
}

export class VmLockError extends Error {
  constructor(public readonly status: 409 | 503, message: string) {
    super(message);
    this.name = "VmLockError";
  }
}

export async function releaseVmMutation(serverId: number, token: string): Promise<void> {
  try {
    const db: SupabaseClient = await createWorkerClient();
    const { error } = await db.rpc("release_vm_mutation", { p_server_id: serverId, p_token: token });
    if (error) throw error;
  } catch {
    // A failed release leaves the lease to expire. Never retry the provider action.
    console.warn("[compute] VM lock release deferred", serverId);
  }
}

export async function acquireVmMutation(serverId: number, kind: string, ttlSeconds = 900): Promise<VmLease> {
  const token = randomUUID();
  const unavailable = new VmLockError(503, "Unable to verify the operation lock. Refresh before trying again.");
  if (!Number.isSafeInteger(serverId) || serverId < 1) throw unavailable;
  try {
    const db: SupabaseClient = await createWorkerClient();
    const { data, error } = await db.rpc("claim_vm_mutation", {
      p_server_id: serverId, p_kind: kind, p_token: token, p_seconds: ttlSeconds,
    });
    if (error) throw unavailable;
    if (data === "network") throw new VmLockError(409, "Remove managed network attachments before continuing.");
    if (data === "volume") throw new VmLockError(409, "Detach or resolve managed volumes before continuing.");
    if (data === "busy" || data === "missing") throw new VmLockError(409, "This server is busy or no longer available. Refresh its status.");
    if (data !== "acquired") throw unavailable;
    return { token, release: () => releaseVmMutation(serverId, token) };
  } catch (error) {
    throw error instanceof VmLockError ? error : unavailable;
  }
}
