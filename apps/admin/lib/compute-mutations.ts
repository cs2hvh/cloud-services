import { randomUUID } from "node:crypto";
import { after, NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { LinodeClient } from "@/lib/services/linode/client";
import type { LinodeInstance } from "@/lib/services/linode/types";

type VmBackground = (work: () => Promise<void>) => void;

// Uses the same service-role lease as the web app. Never bypass a missing RPC.
export async function withAdminVmLease(
  db: SupabaseClient, id: number, kind: "delete" | "power",
  run: (defer: VmBackground) => Promise<NextResponse>,
): Promise<NextResponse> {
  const token = randomUUID();
  const unavailable = () => NextResponse.json(
    { error: "Unable to verify the VM operation lock. No request was submitted." }, { status: 503 },
  );
  try {
    const { data, error } = await db.rpc("claim_vm_mutation", {
      p_server_id: id, p_kind: kind, p_token: token, p_seconds: kind === "delete" ? 600 : 300,
    });
    if (error) return unavailable();
    if (data === "missing") return NextResponse.json({ error: "Server not found" }, { status: 404 });
    if (data === "busy" || data === "volume" || data === "network") {
      const message = data === "volume" ? "Detach managed volumes first."
        : data === "network" ? "Remove managed network attachments first."
        : "A server operation is in progress. Refresh before retrying.";
      return NextResponse.json({ error: message }, { status: 409 });
    }
    if (data !== "acquired") return unavailable();
  } catch {
    return unavailable();
  }

  async function release() {
    try {
      const { error } = await db.rpc("release_vm_mutation", { p_server_id: id, p_token: token });
      if (error) throw error;
    } catch {
      console.warn("[Admin VM] Lock will expire", id);
    }
  }
  let watching = false;
  try {
    return await run(task => {
      watching = true;
      after(async () => {
        try { await task(); } finally { await release(); }
      });
    });
  } finally {
    if (!watching) await release();
  }
}

const ENDPOINT = { start: "boot", stop: "shutdown", reboot: "reboot" } as const;
type Action = keyof typeof ENDPOINT;
type PowerState = "running" | "stopped";
type PowerResult =
  | { ok: true; status: PowerState; pending: boolean }
  | { ok: false; code: "INVALID_STATE" | "PROVIDER_ERROR"; httpStatus: 409 | 502 | 503; message: string };

export async function submitPower(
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
