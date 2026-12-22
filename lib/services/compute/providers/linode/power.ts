import { withVmLease, type VmBackground } from "@/lib/services/compute/with-vm-lease";
import { VmLockError } from "@/lib/services/compute/mutation-lock";
import type { SupabaseClient } from "@supabase/supabase-js";
import { LinodeClient } from "@/lib/services/linode/client";
import type { LinodeInstance } from "@/lib/services/linode/types";

const ENDPOINT = { start: "boot", stop: "shutdown", reboot: "reboot" } as const;
type Action = keyof typeof ENDPOINT;
type PowerState = "running" | "stopped";
type PowerResult =
  | { ok: true; status: PowerState; pending: boolean }
  | { ok: false; code: "INVALID_STATE" | "PROVIDER_ERROR"; httpStatus: 409 | 502 | 503; message: string };

/**
 * A successful POST starts a job. Only an observed target state may change
 * inventory. For reboot we must also observe the machine leave "running".
 * Both callers have already loaded an owner-scoped VM from the database.
 */
export async function linodePower(
  db: SupabaseClient,
  server: { id: number; linode_id: number | null; status: string },
  action: Action,
): Promise<PowerResult> {
  try {
    return await withVmLease(server.id, "power", defer => submitPower(db, server, action, defer), 210);
  } catch (e) {
    if (e instanceof VmLockError) return { ok: false, code: "INVALID_STATE", httpStatus: e.status, message: e.message };
    throw e;
  }
}

async function submitPower(
  db: SupabaseClient,
  server: { id: number; linode_id: number | null; status: string },
  action: Action,
  after: VmBackground,
): Promise<PowerResult> {
  const id = Number(server.linode_id);
  const prior = server.status;
  if (!Number.isSafeInteger(id) || id <= 0 || (prior !== "running" && prior !== "stopped")) {
    return { ok: false, code: "INVALID_STATE", httpStatus: 409, message: "Server is not ready for a power action." };
  }

  const path = `/linode/instances/${id}`;
  const target = action === "stop" ? "stopped" : "running";
  let sawRestart = false;

  async function observe(): Promise<boolean> {
    const instance = await LinodeClient.request<LinodeInstance>(
      "GET", path, undefined, { timeout: 4000, retry: false },
    );
    if (instance.id !== id) return false;
    if (["rebooting", "shutting_down", "booting", "offline", "stopped"].includes(instance.status)) {
      sawRestart = true;
    }
    const ready = target === "running"
      ? instance.status === "running" && (action !== "reboot" || sawRestart)
      : instance.status === "offline" || instance.status === "stopped";
    if (!ready) return false;

    // A resize, deletion or newer power action may have won the race.
    const { data, error } = await db.from("servers").update({ status: target })
      .eq("id", server.id).eq("linode_id", id).eq("status", prior).select("id").maybeSingle();
    if (error) throw error;
    return !!data;
  }

  function followUp() {
    after(async () => {
      const deadline = Date.now() + 120_000;
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 4_000));
        try {
          if (await observe()) return;
        } catch (error) {
          const code = (error as { code?: string })?.code;
          if (code === "NOT_FOUND" || code === "AUTH") break;
        }
      }
      console.warn("[VM Power] Could not confirm operation", { serverId: server.id, action });
    });
  }

  try {
    await LinodeClient.request("POST", `${path}/${ENDPOINT[action]}`, {}, { retry: false });
  } catch (error) {
    const code = (error as { code?: string })?.code;
    // After a region move the destination can read as offline before the
    // provider releases its job lock. This is a rejection, not an accepted boot.
    if (code === "INVALID" && /\bbusy\b/i.test(String((error as { message?: string }).message))) {
      return {
        ok: false, code: "INVALID_STATE", httpStatus: 409,
        message: "The server is finishing another operation. Wait for it to finish and refresh before retrying.",
      };
    }
    // An ambiguous failure can mean the provider accepted the request but
    // the response was lost. Observe it without ever resubmitting the job.
    if (code === "TIMEOUT" || code === "SERVER") followUp();
    console.warn("[VM Power] Submission failed", { serverId: server.id, action, code });
    return {
      ok: false, code: "PROVIDER_ERROR", httpStatus: 502,
      message: "Could not confirm the power request. Check server status before trying again.",
    };
  }

  try {
    if (await observe()) return { ok: true, pending: false, status: target };
  } catch {
    // A read or persistence error after submission does not undo the job.
  }
  followUp();
  return { ok: true, pending: true, status: prior };
}
