import type { SupabaseClient } from "@supabase/supabase-js";
import type { DestroyServerResult } from "./server-lifecycle";

export const allowNewProtection = () => process.env.VM_DELETION_PROTECTION === "on";

const IN_FLIGHT_MS = 15 * 60_000;
const unavailable: DestroyServerResult = {
  success: false,
  guardError: "PROTECTION_UNAVAILABLE",
  message: "Unable to verify deletion protection. The delete request was not sent.",
};

// Compatibility is limited to PostgreSQL explicitly confirming the protection
// column is absent. A stale schema cache, timeout or missing grant is not proof.
async function legacyWithoutGuard(db: SupabaseClient, serverId: number, ownerId: string) {
  if (allowNewProtection()) return false;
  const { error } = await db.from("servers").select("customer_delete_protection")
    .eq("id", serverId).eq("owner_id", ownerId).maybeSingle();
  return error?.code === "42703" && error.message.includes("customer_delete_protection");
}

/**
 * Toggle and delete compete in a single conditional UPDATE on the same row.
 * A lost deletion claim allows a later DELETE to resume, never a concurrent
 * enable while the original provider result remains uncertain.
 */
export async function customerDestroy(
  db: SupabaseClient,
  serverId: number,
  ownerId: string,
  destroy: () => Promise<DestroyServerResult>,
): Promise<DestroyServerResult> {
  if (!ownerId) return unavailable;
  const claim = new Date().toISOString();
  const stale = new Date(Date.now() - IN_FLIGHT_MS).toISOString();
  try {
    const { data, error } = await db.from("servers")
      .update({ customer_delete_started_at: claim })
      .eq("id", serverId).eq("owner_id", ownerId)
      .is("customer_delete_protection", null)
      .or(`customer_delete_started_at.is.null,customer_delete_started_at.lt.${stale}`)
      .select("id").maybeSingle();

    if (error) {
      if (["42703", "PGRST204"].includes(error.code) && await legacyWithoutGuard(db, serverId, ownerId)) {
        return destroy();
      }
      return unavailable;
    }
    if (!data) {
      const state = await db.from("servers")
        .select("customer_delete_protection,customer_delete_started_at")
        .eq("id", serverId).eq("owner_id", ownerId).maybeSingle();
      if (state.error || !state.data) return unavailable;
      if (state.data.customer_delete_protection) {
        return {
          success: false, guardError: "DELETE_PROTECTED",
          message: "Deletion protection is on. Turn it off in the server settings before deleting.",
        };
      }
      if (state.data.customer_delete_started_at) {
        return {
          success: false, guardError: "DELETE_PENDING",
          message: "A deletion is already in progress. Check the server status before retrying.",
        };
      }
      return unavailable;
    }
  } catch {
    return unavailable;
  }

  const result = await destroy();
  // A successful teardown removes the row or leaves a terminal billing record.
  // Never clear a newer claim or reopen an ambiguous operation for activation.
  if (!result.success && !result.providerUncertain) {
    try {
      const { error } = await db.from("servers").update({ customer_delete_started_at: null })
        .eq("id", serverId).eq("owner_id", ownerId).eq("customer_delete_started_at", claim);
      if (error) console.warn("[VM Delete] Could not release deletion claim", serverId);
    } catch {
      console.warn("[VM Delete] Could not release deletion claim", serverId);
    }
  }
  return result;
}
