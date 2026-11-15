import { NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { AuditLogService } from "@/lib/audit";
import { requireCustomerDataAccess } from "@admin/lib/customer-data";
import { userDirectory } from "@admin/lib/billing-admin";

export const dynamic = "force-dynamic";

/**
 * Operator controls over a customer's AI API access.
 *
 *   block        org hard_cap_cents = 0 on every org they own or pay for
 *   unblock      back to NULL - but only where WE set it to 0; a cap the
 *                customer chose for themselves is never touched
 *   revoke_keys  revoked_at = now() on every live key in those orgs
 *
 * These act through columns the gateway already enforces: a hard cap of 0
 * refuses every request (a stored 0 is a deliberate block, distinct from
 * NULL = no cap), and a revoked key fails authentication. The gateway caches
 * a key lookup - cap included - for 60 seconds, so either takes effect
 * within about a minute. No gateway change is needed.
 *
 * Built because balance enforcement was off at launch: two accounts ran up
 * $1,994 with no wallet, and one of them still held four live keys weeks
 * later. Every action is audited with what it changed from.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ userId: string }> },
) {
  const access = await requireCustomerDataAccess();
  if (!access.ok) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const { userId } = await params;
  // It is interpolated into a PostgREST filter below, so only a real UUID
  // gets that far - never a string that could reshape the filter.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)) {
    return NextResponse.json({ error: "Invalid customer id" }, { status: 400 });
  }
  const body = (await request.json().catch(() => ({}))) as { action?: string };
  const action = body.action;
  if (action !== "block" && action !== "unblock" && action !== "revoke_keys") {
    return NextResponse.json(
      { error: "action must be block, unblock or revoke_keys" },
      { status: 400 },
    );
  }

  try {
    const supabase = await createServiceClient();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const inference = (supabase as any).schema("inference");

    // Every org this person owns or is the payer for: blocking one and
    // leaving a second open would look like a block and not be one.
    const { data: orgs, error: orgErr } = await inference
      .from("orgs")
      .select("id, name, slug, hard_cap_cents, owner_user_id, billing_user_id")
      .or(`owner_user_id.eq.${userId},billing_user_id.eq.${userId}`);
    if (orgErr) {
      return NextResponse.json({ error: "Could not read the customer's AI accounts" }, { status: 502 });
    }
    const orgRows = (orgs ?? []) as {
      id: string;
      name: string | null;
      slug: string | null;
      hard_cap_cents: number | string | null;
    }[];
    if (orgRows.length === 0) {
      return NextResponse.json({ error: "This customer has no AI account" }, { status: 404 });
    }
    const orgIds = orgRows.map((o) => o.id);
    const before = orgRows.map((o) => ({
      orgId: o.id,
      hardCapCents: o.hard_cap_cents === null ? null : Number(o.hard_cap_cents),
    }));

    let changed = 0;
    if (action === "block") {
      const { data, error } = await inference
        .from("orgs")
        .update({ hard_cap_cents: 0 })
        .in("id", orgIds)
        .select("id");
      if (error) return NextResponse.json({ error: "Block failed" }, { status: 502 });
      changed = (data ?? []).length;
    } else if (action === "unblock") {
      // Only lift a block - a 0 cap. Any other cap is the customer's own.
      const { data, error } = await inference
        .from("orgs")
        .update({ hard_cap_cents: null })
        .in("id", orgIds)
        .eq("hard_cap_cents", 0)
        .select("id");
      if (error) return NextResponse.json({ error: "Unblock failed" }, { status: 502 });
      changed = (data ?? []).length;
    } else {
      const { data, error } = await inference
        .from("api_keys")
        .update({ revoked_at: new Date().toISOString() })
        .in("org_id", orgIds)
        .is("revoked_at", null)
        .select("id");
      if (error) return NextResponse.json({ error: "Revoke failed" }, { status: 502 });
      changed = (data ?? []).length;
    }

    const person = (await userDirectory(supabase)).get(userId);
    try {
      await AuditLogService.create({
        user_id: access.userId,
        user_email: access.email,
        user_role: "admin",
        action: "update",
        service_type: "ai_agent",
        service_id: userId,
        service_name: person?.email ?? userId,
        metadata: {
          operation: `admin.billing.ai_access.${action}`,
          via: "admin-panel billing/customers",
          orgs: orgIds,
          before,
          changed,
        },
        user_agent: request.headers.get("user-agent") || undefined,
      });
    } catch {
      // the change is made; an audit failure must not report it as failed
    }

    return NextResponse.json({ ok: true, action, changed, orgs: orgIds.length });
  } catch (err) {
    console.error("[Admin billing] ai-access failed:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
