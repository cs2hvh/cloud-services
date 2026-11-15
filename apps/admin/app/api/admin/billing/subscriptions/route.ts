import { NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/server";
import { requireCustomerDataAccess } from "@admin/lib/customer-data";
import { billingSchema, num, userDirectory } from "@admin/lib/billing-admin";

export const dynamic = "force-dynamic";

/**
 * Recurring Stripe top-ups and domain purchases - the two things a customer
 * buys that are not a one-off wallet top-up.
 */
export async function GET() {
  const access = await requireCustomerDataAccess();
  if (!access.ok) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  try {
    const supabase = await createServiceClient();
    const billing = billingSchema(supabase);

    const [subsRes, domainsRes, people] = await Promise.all([
      billing
        .from("recurring_topups")
        .select(
          "id, user_id, stripe_subscription_id, amount, currency, interval, status, cancel_at_period_end, canceled_at, created_at, updated_at",
        )
        .order("created_at", { ascending: false }),
      supabase
        .from("domain_purchase_requests")
        .select(
          "id, user_id, domain, status, purchase_price, renewal_price, currency, provider, last_error, created_at, updated_at",
        )
        .order("created_at", { ascending: false })
        .limit(1000),
      userDirectory(supabase),
    ]);

    const who = (id: string | null) => {
      const p = id ? people.get(id) : undefined;
      return { email: p?.email ?? null, name: p?.name ?? null };
    };

    return NextResponse.json({
      subscriptions: {
        error: subsRes.error?.message ?? null,
        rows: ((subsRes.data ?? []) as Record<string, unknown>[]).map((s) => ({
          id: s.id as string,
          userId: s.user_id as string,
          ...who(s.user_id as string),
          stripeSubscriptionId: (s.stripe_subscription_id as string | null) ?? null,
          amount: num(s.amount),
          currency: String(s.currency ?? "usd").toUpperCase(),
          interval: s.interval as string,
          status: s.status as string,
          cancelAtPeriodEnd: Boolean(s.cancel_at_period_end),
          canceledAt: (s.canceled_at as string | null) ?? null,
          createdAt: s.created_at as string,
        })),
      },
      domains: {
        error: domainsRes.error?.message ?? null,
        rows: ((domainsRes.data ?? []) as Record<string, unknown>[]).map((d) => ({
          id: d.id as string,
          userId: (d.user_id as string | null) ?? null,
          ...who((d.user_id as string | null) ?? null),
          domain: d.domain as string,
          status: d.status as string,
          purchasePrice: d.purchase_price === null ? null : num(d.purchase_price),
          renewalPrice: d.renewal_price === null ? null : num(d.renewal_price),
          currency: String(d.currency ?? "usd").toUpperCase(),
          provider: (d.provider as string | null) ?? null,
          lastError: (d.last_error as string | null) ?? null,
          createdAt: d.created_at as string,
        })),
      },
    });
  } catch (err) {
    console.error("[Admin billing] subscriptions failed:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
