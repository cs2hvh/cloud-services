import { NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { requireCustomerDataAccess } from "@admin/lib/customer-data";
import {
  LEDGER_STALE_AFTER_HOURS,
  WALLET_OUTLIER_USD,
  billingSchema,
  isCash,
  methodOf,
  num,
  readAll,
  round2,
  userDirectory,
  type PaymentMethod,
} from "@admin/lib/billing-admin";

export const dynamic = "force-dynamic";

type Row = {
  user_id: string | null;
  type: string;
  status: string;
  service_type: string | null;
  amount: string | number;
  created_at: string;
  stripe_session_id: string | null;
  stripe_payment_intent: string | null;
  stripe_invoice_id: string | null;
};

const SPEND_TYPES = new Set(["usage", "setup", "recurring", "purchase"]);

/**
 * Billing overview. Four kinds of money, never added together:
 * cash received, free credit granted, wallet spend, and unpaid usage.
 */
export async function GET(request: Request) {
  const access = await requireCustomerDataAccess();
  if (!access.ok) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const days = Math.min(
    365,
    Math.max(1, parseInt(new URL(request.url).searchParams.get("days") || "30", 10) || 30),
  );
  const since = new Date(Date.now() - days * 86_400_000);

  try {
    const supabase = await createServiceClient();
    const billing = billingSchema(supabase);

    const [all, wallets, subs, sweep, people] = await Promise.all([
      readAll<Row>((from, to) =>
        billing
          .from("transactions")
          .select(
            "user_id, type, status, service_type, amount, created_at, stripe_session_id, stripe_payment_intent, stripe_invoice_id",
          )
          .order("created_at", { ascending: true })
          .range(from, to),
      ),
      billing.from("user_credits").select("user_id, credit_balance"),
      billing.from("recurring_topups").select("status, amount, interval"),
      billing
        .from("sweep_runs")
        .select("started_at, finished_at, problems")
        .order("started_at", { ascending: false })
        .limit(1),
      userDirectory(supabase),
    ]);

    if (all.error) {
      return NextResponse.json({ error: `Ledger unreadable: ${all.error}` }, { status: 502 });
    }

    const cash = { allTime: 0, window: 0, card: 0, crypto: 0, payments: 0 };
    const free = { coupon: 0, manual: 0, cardTest: 0, cardTestRows: 0 };
    const refunds = { allTime: 0, window: 0 };
    const spendByService = new Map<string, number>();
    let spendWindow = 0;
    const unpaidByService = new Map<string, { usd: number; rows: number }>();
    let unpaidAll = 0;
    const pending: { method: PaymentMethod; amount: number; at: string; userId: string | null }[] = [];
    const daily = new Map<string, { day: string; cash: number; spend: number }>();
    const payingCustomers = new Set<string>();
    let lastLedgerAt: string | null = null;

    for (const t of all.rows) {
      const amt = num(t.amount);
      const inWindow = Date.parse(t.created_at) >= since.getTime();
      const method = methodOf(t);
      const day = t.created_at.slice(0, 10);
      if (!lastLedgerAt || t.created_at > lastLedgerAt) lastLedgerAt = t.created_at;

      if (t.status === "pending") {
        if (t.type === "topup") pending.push({ method, amount: amt, at: t.created_at, userId: t.user_id });
        continue;
      }

      if (t.type === "topup" && t.status === "completed") {
        if (isCash(method)) {
          cash.allTime += amt;
          cash.payments += 1;
          if (method === "card") cash.card += amt;
          if (method === "crypto") cash.crypto += amt;
          if (t.user_id) payingCustomers.add(t.user_id);
          if (inWindow) {
            cash.window += amt;
            const d = daily.get(day) ?? { day, cash: 0, spend: 0 };
            d.cash += amt;
            daily.set(day, d);
          }
        } else if (method === "card_test") {
          free.cardTest += amt;
          free.cardTestRows += 1;
        } else {
          free.manual += amt;
        }
        continue;
      }

      if (t.type === "coupon" && t.status === "completed") {
        free.coupon += amt;
        continue;
      }

      if (t.type === "refund" && t.status === "completed") {
        refunds.allTime += amt;
        if (inWindow) refunds.window += amt;
        continue;
      }

      if (SPEND_TYPES.has(t.type)) {
        const svc = t.service_type ?? "other";
        if (t.status === "completed" && inWindow) {
          spendWindow += amt;
          spendByService.set(svc, (spendByService.get(svc) ?? 0) + amt);
          const d = daily.get(day) ?? { day, cash: 0, spend: 0 };
          d.spend += amt;
          daily.set(day, d);
        } else if (t.status === "failed") {
          // A failed usage row is a shortfall the sweep could not collect:
          // owed, not paid. All-time, because a debt does not age out.
          unpaidAll += amt;
          const u = unpaidByService.get(svc) ?? { usd: 0, rows: 0 };
          u.usd += amt;
          u.rows += 1;
          unpaidByService.set(svc, u);
        }
      }
    }

    // Wallets. Outliers are reported by name, never folded into the total.
    const walletRows = (wallets.data ?? []) as { user_id: string; credit_balance: string | number }[];
    let held = 0;
    let funded = 0;
    const outliers: { userId: string; email: string | null; balance: number }[] = [];
    for (const w of walletRows) {
      const b = num(w.credit_balance);
      if (b >= WALLET_OUTLIER_USD) {
        outliers.push({ userId: w.user_id, email: people.get(w.user_id)?.email ?? null, balance: round2(b) });
        continue;
      }
      held += b;
      if (b > 0) funded += 1;
    }

    // Subscriptions, as a monthly equivalent so the intervals compare.
    const perMonth: Record<string, number> = { week: 52 / 12, month: 1, year: 1 / 12, day: 365 / 12 };
    const subRows = (subs.data ?? []) as { status: string; amount: string | number; interval: string }[];
    const activeSubs = subRows.filter((s) => s.status === "active");

    const series: { day: string; cash: number; spend: number }[] = [];
    for (let i = days - 1; i >= 0; i--) {
      const day = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
      const d = daily.get(day);
      series.push({ day, cash: round2(d?.cash ?? 0), spend: round2(d?.spend ?? 0) });
    }

    const ledgerAgeHours = lastLedgerAt ? (Date.now() - Date.parse(lastLedgerAt)) / 3_600_000 : null;

    return NextResponse.json({
      days,
      truncated: all.truncated,
      cash: {
        allTimeUsd: round2(cash.allTime),
        windowUsd: round2(cash.window),
        cardUsd: round2(cash.card),
        cryptoUsd: round2(cash.crypto),
        payments: cash.payments,
        payingCustomers: payingCustomers.size,
      },
      refunds: { allTimeUsd: round2(refunds.allTime), windowUsd: round2(refunds.window) },
      freeCredit: {
        couponUsd: round2(free.coupon),
        manualUsd: round2(free.manual),
        stripeTestUsd: round2(free.cardTest),
        stripeTestRows: free.cardTestRows,
      },
      spend: {
        windowUsd: round2(spendWindow),
        byService: [...spendByService.entries()]
          .map(([service, usd]) => ({ service, usd: round2(usd) }))
          .sort((a, b) => b.usd - a.usd),
      },
      unpaid: {
        allTimeUsd: round2(unpaidAll),
        byService: [...unpaidByService.entries()]
          .map(([service, v]) => ({ service, usd: round2(v.usd), rows: v.rows }))
          .sort((a, b) => b.usd - a.usd),
      },
      wallets: {
        accounts: walletRows.length,
        funded,
        heldUsd: round2(held),
        outliers,
        error: wallets.error?.message ?? null,
      },
      pending: pending
        .sort((a, b) => a.at.localeCompare(b.at))
        .map((p) => ({ ...p, email: p.userId ? (people.get(p.userId)?.email ?? null) : null })),
      subscriptions: {
        active: activeSubs.length,
        total: subRows.length,
        monthlyEquivalentUsd: round2(
          activeSubs.reduce((s, r) => s + num(r.amount) * (perMonth[r.interval] ?? 1), 0),
        ),
      },
      freshness: {
        lastLedgerAt,
        ledgerAgeHours: ledgerAgeHours === null ? null : Math.round(ledgerAgeHours * 10) / 10,
        stale: ledgerAgeHours === null || ledgerAgeHours > LEDGER_STALE_AFTER_HOURS,
        lastSweepAt: (sweep.data?.[0]?.started_at as string | undefined) ?? null,
      },
      series,
    });
  } catch (err) {
    console.error("[Admin billing] overview failed:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
