import { NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { auditCustomerRead, requireCustomerDataAccess } from "@admin/lib/customer-data";
import {
  LEDGER_COLUMNS,
  METHOD_LABEL,
  billingSchema,
  methodOf,
  num,
  stripeLink,
  userDirectory,
  type LedgerRow,
  type PaymentMethod,
} from "@admin/lib/billing-admin";

export const dynamic = "force-dynamic";

const PAYMENT_TYPES = ["topup", "refund", "coupon", "purchase"];
const CSV_MAX_ROWS = 50_000;

/**
 * The ledger, filtered and paged on the server. Every row in
 * billing.transactions is reachable here - nothing is capped at 1000.
 *
 *   kind     payments (money in and credit grants) | all
 *   method   card | card_test | crypto | manual | coupon | wallet
 *   type, status, service, user (email or name fragment, or a user id),
 *   q (description / Stripe id fragment), from, to (YYYY-MM-DD)
 *   format=csv   the whole filtered set, audited
 */
export async function GET(request: Request) {
  const access = await requireCustomerDataAccess();
  if (!access.ok) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const sp = new URL(request.url).searchParams;
  const kind = sp.get("kind") === "payments" ? "payments" : "all";
  const method = sp.get("method") as PaymentMethod | null;
  const type = sp.get("type");
  const status = sp.get("status");
  const service = sp.get("service");
  const userQ = (sp.get("user") ?? "").trim().toLowerCase();
  const q = (sp.get("q") ?? "").trim().replace(/[,()%*]/g, "");
  const from = sp.get("from");
  const to = sp.get("to");
  const csv = sp.get("format") === "csv";
  const page = Math.max(1, parseInt(sp.get("page") || "1", 10) || 1);
  const pageSize = Math.min(200, Math.max(10, parseInt(sp.get("pageSize") || "50", 10) || 50));

  try {
    const supabase = await createServiceClient();
    const billing = billingSchema(supabase);
    const people = await userDirectory(supabase);

    // A customer filter is resolved to ids first; one that matches nobody
    // returns nothing rather than silently ignoring the filter.
    let userIds: string[] | null = null;
    if (userQ) {
      userIds = [...people.values()]
        .filter(
          (p) =>
            p.id === userQ ||
            (p.email ?? "").toLowerCase().includes(userQ) ||
            (p.name ?? "").toLowerCase().includes(userQ),
        )
        .map((p) => p.id);
      if (userIds.length === 0) {
        return csv
          ? new NextResponse("", { headers: { "content-type": "text/csv" } })
          : NextResponse.json({ rows: [], total: 0, page, pageSize });
      }
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const build = (selectCount: boolean): any => {
      let qb = billing
        .from("transactions")
        .select(LEDGER_COLUMNS, selectCount ? { count: "exact" } : undefined);
      if (kind === "payments") qb = qb.in("type", PAYMENT_TYPES);
      if (type) qb = qb.eq("type", type);
      if (status) qb = qb.eq("status", status);
      if (service) qb = qb.eq("service_type", service);
      if (userIds) qb = qb.in("user_id", userIds);
      if (from) qb = qb.gte("created_at", `${from}T00:00:00Z`);
      if (to) qb = qb.lt("created_at", new Date(Date.parse(`${to}T00:00:00Z`) + 86_400_000).toISOString());
      if (q) {
        qb = qb.or(
          `description.ilike.*${q}*,stripe_session_id.ilike.*${q}*,stripe_payment_intent.ilike.*${q}*,service_id.ilike.*${q}*`,
        );
      }
      switch (method) {
        case "card":
          qb = qb.like("stripe_session_id", "cs_live_%");
          break;
        case "card_test":
          qb = qb.like("stripe_session_id", "cs_test_%");
          break;
        case "crypto":
          qb = qb.like("stripe_session_id", "zx_%");
          break;
        case "manual":
          qb = qb.eq("type", "topup").is("stripe_session_id", null);
          break;
        case "coupon":
          qb = qb.eq("type", "coupon");
          break;
        case "wallet":
          qb = qb.in("type", ["usage", "setup", "recurring", "purchase"]);
          break;
      }
      return qb.order("created_at", { ascending: false });
    };

    const shape = (t: LedgerRow) => {
      const m = methodOf(t);
      const p = t.user_id ? people.get(t.user_id) : undefined;
      return {
        id: t.id,
        at: t.created_at,
        completedAt: t.completed_at,
        userId: t.user_id,
        email: p?.email ?? null,
        name: p?.name ?? null,
        type: t.type,
        status: t.status,
        service: t.service_type,
        serviceId: t.service_id,
        amount: num(t.amount),
        currency: (t.currency ?? "usd").toUpperCase(),
        balanceAfter: t.balance_after === null ? null : num(t.balance_after),
        description: t.description,
        method: m,
        methodLabel: METHOD_LABEL[m],
        sessionId: t.stripe_session_id,
        paymentIntent: t.stripe_payment_intent,
        invoiceId: t.stripe_invoice_id,
        receiptUrl: t.receipt_url,
        stripeUrl: stripeLink(t),
        metadata: t.metadata,
      };
    };

    if (csv) {
      const rows: ReturnType<typeof shape>[] = [];
      let truncated = false;
      for (let off = 0; off < CSV_MAX_ROWS; off += 1000) {
        const { data, error } = await build(false).range(off, off + 999);
        if (error) return NextResponse.json({ error: error.message }, { status: 502 });
        rows.push(...((data ?? []) as LedgerRow[]).map(shape));
        if ((data ?? []).length < 1000) break;
        if (off + 1000 >= CSV_MAX_ROWS) truncated = true;
      }

      // An export carries customer financial data out of the panel, so it
      // leaves a record of who took what.
      await auditCustomerRead({
        admin: access,
        serviceType: "billing",
        subjectId: userIds?.length === 1 ? userIds[0] : "billing-ledger",
        subjectName: "billing ledger CSV export",
        viewed: `ledger export: ${rows.length} rows`,
        metadata: { kind, method, type, status, service, user: userQ || null, q: q || null, from, to, truncated },
      });

      const esc = (v: unknown) => {
        const s = v === null || v === undefined ? "" : String(v);
        return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const header = [
        "created_at", "email", "name", "user_id", "type", "status", "method", "service",
        "service_id", "amount", "currency", "balance_after", "description",
        "stripe_session_id", "stripe_payment_intent", "receipt_url",
      ];
      const lines = rows.map((r) =>
        [
          r.at, r.email, r.name, r.userId, r.type, r.status, r.methodLabel, r.service,
          r.serviceId, r.amount.toFixed(6), r.currency, r.balanceAfter, r.description,
          r.sessionId, r.paymentIntent, r.receiptUrl,
        ].map(esc).join(","),
      );
      if (truncated) lines.push(`# truncated at ${CSV_MAX_ROWS} rows - narrow the filter`);
      return new NextResponse([header.join(","), ...lines].join("\n"), {
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="billing-${kind}-${new Date().toISOString().slice(0, 10)}.csv"`,
        },
      });
    }

    const offset = (page - 1) * pageSize;
    const { data, error, count } = await build(true).range(offset, offset + pageSize - 1);
    if (error) {
      console.error("[Admin billing] ledger read failed:", error.message);
      return NextResponse.json({ error: "Ledger unreadable" }, { status: 502 });
    }

    return NextResponse.json({
      rows: ((data ?? []) as LedgerRow[]).map(shape),
      total: count ?? 0,
      page,
      pageSize,
    });
  } catch (err) {
    console.error("[Admin billing] ledger failed:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
