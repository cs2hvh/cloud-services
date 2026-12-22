import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { createWorkerClient } from "@/lib/supabase/server";
import { AuditLogService } from "@/lib/audit";
import { linodePower } from "./providers/linode/power";

const id = z.number().int().positive().safe();
const machine = z.object({ id, name: z.string().min(1).max(255) }).strict();
export const fleetRequest = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("power"), action: z.enum(["start", "stop", "reboot"]),
    instances: z.array(machine).min(1).max(12), confirm: z.literal(true) }).strict(),
  z.object({ operation: z.literal("member"), server_id: id, member_id: z.string().uuid(),
    role: z.enum(["viewer", "operator", "remove"]), confirm: z.literal(true) }).strict(),
  z.object({ operation: z.literal("alerts"), server_id: id, cpu_percent: z.number().int().min(1).max(100).nullable(),
    transfer_gb: z.number().int().min(1).max(10_000_000).nullable(), maintenance: z.boolean() }).strict(),
]);
export type FleetRequest = z.infer<typeof fleetRequest>;
export type FleetGrant = { member_id: string; role: "viewer" | "operator" };
export type SharedVM = { id: number; name: string; status: string; location: string | null; role: FleetGrant["role"] };
export type AlertRule = { cpu_percent: number | null; transfer_gb: number | null; maintenance: boolean;
  last_checked_at: string | null; last_error: string | null };
type Machine = { id: number; owner_id: string; name: string; provider: string; linode_id: number; location: string | null; status: string };
type PowerInput = Extract<FleetRequest, { operation: "power" }>;
export type ActionResult = { id: number; outcome: "failed" | "confirmed" | "pending" | "unchanged"; message: string };

const fail = (status: number, message: string) => NextResponse.json({
  error: status === 400 ? "VALIDATION_ERROR" : status === 404 ? "NOT_FOUND" : status === 409 ? "CONFLICT" : "UNAVAILABLE",
  message,
}, { status });
const ok = (data: unknown, status = 200) => NextResponse.json({ data }, { status, headers: { "Cache-Control": "private, no-store" } });
const columns = "id,name,owner_id,status,provider,linode_id,location";
const audit = (userId: string, serverId: number, operation: string, metadata: Record<string, unknown>) =>
  AuditLogService.create({
    user_id: userId, user_role: "user", action: "update", service_type: "compute",
    service_id: String(serverId), metadata: { operation: "compute." + operation, ...metadata },
  }).catch(() => console.warn("[VM fleet] Audit unavailable", serverId, operation));

async function shared(db: SupabaseClient, userId: string) {
  const { data: memberships, error } = await db.from("vm_members").select("server_id,owner_id,role")
    .eq("member_id", userId).order("updated_at", { ascending: false }).limit(501);
  if (error || !memberships || memberships.length > 500) return fail(503, "Could not load the complete shared fleet.");
  if (!memberships.length) return ok([]);
  const { data, error: serversError } = await db.from("servers").select(columns)
    .in("id", memberships.map(m => m.server_id)).eq("provider", "linode").is("billing_end", null);
  if (serversError || !data) return fail(503, "Could not load shared machines.");
  const result: SharedVM[] = [];
  for (const row of data) {
    const grant = memberships.find(m => m.server_id === row.id && m.owner_id === row.owner_id);
    if (grant) result.push({ id: row.id, name: row.name, role: grant.role, location: row.location, status: row.status });
  }
  return ok(result);
}

async function runOne(db: SupabaseClient, userId: string, input: PowerInput, target: PowerInput["instances"][number]): Promise<ActionResult> {
  const { id } = target;
  const cannot = { id, outcome: "failed" as const, message: "Machine changed or permission unavailable. Refresh your fleet." };
  try {
    const { data, error } = await db.from("servers").select(columns).eq("id", id)
      .eq("provider", "linode").is("billing_end", null).maybeSingle();
    const row: Machine | null = data;
    if (error || !row || row.name !== target.name || !row.owner_id) return cannot;
    if (row.owner_id !== userId) {
      const result = await db.from("vm_members").select("role").eq("server_id", id)
        .eq("owner_id", row.owner_id).eq("member_id", userId).maybeSingle();
      if (result.error || result.data?.role !== "operator") return cannot;
    }
    if ((input.action === "start" && row.status === "running") || (input.action === "stop" && row.status === "stopped")) {
      return { id, outcome: "unchanged", message: "Already in the requested state." };
    }
    if ((input.action === "reboot" && row.status !== "running") || !["running","stopped"].includes(row.status)) return cannot;

    const result = await linodePower(db, row, input.action);
    const outcome = result.ok ? (result.pending ? "pending" : "confirmed") : "failed";
    await audit(userId, id, "fleet_power", { action: input.action, outcome, delegated: row.owner_id !== userId });
    return { id, outcome, message: !result.ok ? result.message :
      result.pending ? "Request accepted. Awaiting confirmation." : "Power state confirmed." };
  } catch { return { id, outcome: "failed", message: "Could not confirm. Refresh before retrying." }; }
}

async function runPower(db: SupabaseClient, userId: string, input: PowerInput) {
  if (new Set(input.instances.map(t => t.id)).size !== input.instances.length) return fail(400, "Choose each machine once.");
  const results: ActionResult[] = [];
  for (let i = 0; i < input.instances.length; i += 3) {
    results.push(...await Promise.all(input.instances.slice(i,i+3).map(target => runOne(db, userId, input, target))));
  }
  return ok(results, results.some(r => r.outcome === "pending") ? 202 : 200);
}

export async function manageFleet(req: Request, userId: string) {
  const db: SupabaseClient = await createWorkerClient();
  const query = new URL(req.url).searchParams;
  if (req.method === "GET" && !query.has("server_id")) return shared(db, userId);
  const parsed = req.method === "POST" ? fleetRequest.safeParse(await req.json().catch(() => null)) : null;
  if (parsed && !parsed.success) return fail(400, "Check your selection and confirm the action.");
  const command = parsed?.data;
  if (command?.operation === "power") return runPower(db, userId, command);
  const serverId = command?.server_id ?? Number(query.get("server_id"));
  if (!id.safeParse(serverId).success) return fail(400, "Invalid server ID.");
  const { data: server, error } = await db.from("servers").select("id").eq("id",serverId)
    .eq("provider","linode").eq("owner_id",userId).is("billing_end",null).maybeSingle();
  if (error) return fail(503, "Could not load server settings.");
  if (!server) return fail(404, "Server unavailable.");
  if (!command) {
    const [members, rule] = await Promise.all([
      db.from("vm_members").select("member_id,role").eq("server_id",serverId).eq("owner_id",userId).order("updated_at"),
      db.from("vm_alert_rules").select("cpu_percent,transfer_gb,maintenance,last_checked_at,last_error")
        .eq("server_id",serverId).eq("owner_id",userId).maybeSingle(),
    ]);
    if (members.error || rule.error) return fail(503, "Access and alert settings are unavailable.");
    return ok({ members: members.data, rule: rule.data });
  }

  if (command.operation === "member") {
    const { data, error: failure } = await db.rpc("set_vm_member", {
      p_server_id:serverId, p_owner:userId, p_member:command.member_id, p_role:command.role,
    });
    if (failure) return fail(503, "Unable to save access.");
    if (!data) return fail(409, "Check the verified member ID and current access.");
    await audit(userId,serverId,"member",{ member_id:command.member_id, role:command.role });
    return ok({ saved:true });
  }
  const { cpu_percent, transfer_gb, maintenance } = command;
  const enabled = !!(cpu_percent || transfer_gb || maintenance);
  const { error: writeError } = enabled
    ? await db.from("vm_alert_rules").upsert({server_id:serverId,owner_id:userId,cpu_percent,transfer_gb,maintenance,
        last_checked_at:null,last_error:null,updated_at:new Date().toISOString()})
    : await db.from("vm_alert_rules").delete().eq("server_id",serverId).eq("owner_id",userId);
  if (writeError) return fail(503, "Unable to save alert settings.");
  await audit(userId,serverId,"alerts",{ cpu_percent,transfer_gb,maintenance });
  return ok({ saved:true });
}
