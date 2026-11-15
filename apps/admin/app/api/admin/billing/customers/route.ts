import { NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { requireCustomerDataAccess } from "@admin/lib/customer-data";
import {
  WALLET_OUTLIER_USD,
  billingSchema,
  isCash,
  methodOf,
  num,
  readAll,
  round2,
  userDirectory,
} from "@admin/lib/billing-admin";

export const dynamic = "force-dynamic";

type Row = {
  user_id: string | null;
  type: string;
  status: string;
  amount: string | number;
  created_at: string;
  stripe_session_id: string | null;
  stripe_payment_intent: string | null;
  stripe_invoice_id: string | null;
};

type Acc = {
  paidUsd: number;
  payments: number;
  freeCreditUsd: number;
  testCreditUsd: number;
  spentUsd: number;
  unpaidUsd: number;
  refundedUsd: number;
  lastPaymentAt: string | null;
  lastActivityAt: string | null;
};

const SPEND_TYPES = new Set(["usage", "setup", "recurring", "purchase"]);

/**
 * One row per customer who has a wallet or any ledger history.
 *
 * "Paid" is cash only - live card and completed crypto. Coupons and staff
 * grants are free credit, and Stripe test-mode top-ups are kept apart from
 * both: they filled wallets without any money moving, and a customer whose
 * spend is covered by them has not paid for it.
 */
export async function GET() {
  const access = await requireCustomerDataAccess();
  if (!access.ok) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  try {
    const supabase = await createServiceClient();
    const billing = billingSchema(supabase);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const inference = (supabase as any).schema("inference");
    const [ledger, wallets, subs, people, orgsRes, keysRes] = await Promise.all([
      readAll<Row>((from, to) =>
        billing
          .from("transactions")
          .select(
            "user_id, type, status, amount, created_at, stripe_session_id, stripe_payment_intent, stripe_invoice_id",
          )
          .order("created_at", { ascending: true })
          .range(from, to),
      ),
      billing.from("user_credits").select("user_id, credit_balance, stripe_customer_id"),
      billing.from("recurring_topups").select("user_id, status"),
      userDirectory(supabase),
      inference.from("orgs").select("id, owner_user_id, billing_user_id, hard_cap_cents"),
      inference.from("api_keys").select("org_id").is("revoked_at", null),
    ]);

    // AI API access, per person: the orgs they own or pay for, how many keys
    // still authenticate, and whether we have blocked them (org cap of 0).
    // Null when unreadable - unknown, never "no access".
    const aiByUser = new Map<string, { orgs: number; liveKeys: number; blockedOrgs: number }>();
    const aiReadable = !orgsRes.error && !keysRes.error;
    if (aiReadable) {
      const liveByOrg = new Map<string, number>();
      for (const k of (keysRes.data ?? []) as { org_id: string }[]) {
        liveByOrg.set(k.org_id, (liveByOrg.get(k.org_id) ?? 0) + 1);
      }
      for (const o of (orgsRes.data ?? []) as {
        id: string;
        owner_user_id: string | null;
        billing_user_id: string | null;
        hard_cap_cents: number | string | null;
      }[]) {
        for (const uid of new Set([o.owner_user_id, o.billing_user_id].filter(Boolean) as string[])) {
          const a = aiByUser.get(uid) ?? { orgs: 0, liveKeys: 0, blockedOrgs: 0 };
          a.orgs += 1;
          a.liveKeys += liveByOrg.get(o.id) ?? 0;
          if (o.hard_cap_cents !== null && Number(o.hard_cap_cents) === 0) a.blockedOrgs += 1;
          aiByUser.set(uid, a);
        }
      }
    }
    if (ledger.error) {
      return NextResponse.json({ error: `Ledger unreadable: ${ledger.error}` }, { status: 502 });
    }

    const blank = (): Acc => ({
      paidUsd: 0,
      payments: 0,
      freeCreditUsd: 0,
      testCreditUsd: 0,
      spentUsd: 0,
      unpaidUsd: 0,
      refundedUsd: 0,
      lastPaymentAt: null,
      lastActivityAt: null,
    });
    const acc = new Map<string, Acc>();

    for (const t of ledger.rows) {
      if (!t.user_id) continue;
      const a = acc.get(t.user_id) ?? blank();
      const amt = num(t.amount);
      const m = methodOf(t);
      if (!a.lastActivityAt || t.created_at > a.lastActivityAt) a.lastActivityAt = t.created_at;

      if (t.type === "topup" && t.status === "completed") {
        if (isCash(m)) {
          a.paidUsd += amt;
          a.payments += 1;
          if (!a.lastPaymentAt || t.created_at > a.lastPaymentAt) a.lastPaymentAt = t.created_at;
        } else if (m === "card_test") {
          a.testCreditUsd += amt;
        } else {
          a.freeCreditUsd += amt;
        }
      } else if (t.type === "coupon" && t.status === "completed") {
        a.freeCreditUsd += amt;
      } else if (t.type === "refund" && t.status === "completed") {
        a.refundedUsd += amt;
      } else if (SPEND_TYPES.has(t.type)) {
        if (t.status === "completed") a.spentUsd += amt;
        else if (t.status === "failed") a.unpaidUsd += amt;
      }
      acc.set(t.user_id, a);
    }

    const walletBy = new Map(
      ((wallets.data ?? []) as { user_id: string; credit_balance: string | number; stripe_customer_id: string | null }[]).map(
        (w) => [w.user_id, w],
      ),
    );
    const activeSubs = new Map<string, number>();
    for (const s of (subs.data ?? []) as { user_id: string; status: string }[]) {
      if (s.status === "active") activeSubs.set(s.user_id, (activeSubs.get(s.user_id) ?? 0) + 1);
    }

    // Everyone with a wallet, any billing history, OR an AI account. An
    // account with live keys and no billing yet is exactly the one that can
    // run up a bill with nothing behind it - leaving it off this list would
    // make it impossible to block from here.
    const ids = new Set<string>([...acc.keys(), ...walletBy.keys(), ...aiByUser.keys()]);
    const rows = [...ids].map((id) => {
      const a = acc.get(id) ?? blank();
      const w = walletBy.get(id);
      const balance = w ? num(w.credit_balance) : null;
      const p = people.get(id);
      return {
        userId: id,
        email: p?.email ?? null,
        name: p?.name ?? null,
        balanceUsd: balance === null ? null : round2(balance),
        // An internal or test wallet, not a customer balance.
        balanceOutlier: balance !== null && balance >= WALLET_OUTLIER_USD,
        stripeCustomerId: w?.stripe_customer_id ?? null,
        paidUsd: round2(a.paidUsd),
        payments: a.payments,
        freeCreditUsd: round2(a.freeCreditUsd),
        testCreditUsd: round2(a.testCreditUsd),
        spentUsd: round2(a.spentUsd),
        unpaidUsd: round2(a.unpaidUsd),
        refundedUsd: round2(a.refundedUsd),
        activeSubscriptions: activeSubs.get(id) ?? 0,
        ai: aiReadable
          ? (() => {
              const a = aiByUser.get(id);
              if (!a) return { hasAccount: false, liveKeys: 0, blocked: false };
              return {
                hasAccount: true,
                liveKeys: a.liveKeys,
                // Blocked only if EVERY org is capped at 0; one open org
                // means the person can still spend.
                blocked: a.blockedOrgs === a.orgs,
              };
            })()
          : null,
        lastPaymentAt: a.lastPaymentAt,
        lastActivityAt: a.lastActivityAt,
      };
    });

    // Who owes money first, then who has paid most: the order staff work in.
    rows.sort((x, y) => y.unpaidUsd - x.unpaidUsd || y.paidUsd - x.paidUsd || y.spentUsd - x.spentUsd);

    return NextResponse.json({ rows, truncated: ledger.truncated });
  } catch (err) {
    console.error("[Admin billing] customers failed:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
