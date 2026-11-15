/**
 * Server-side helpers for the Billing & Payments section.
 *
 * Everything money-shaped in this platform lands in billing.transactions,
 * and the same table holds things that look alike and are nothing alike:
 *
 *   CASH         a live Stripe checkout (cs_live_…) or a completed crypto
 *                deposit (zx_…). Money that actually arrived.
 *   TEST MONEY   a Stripe TEST-mode checkout (cs_test_…). It credited a
 *                wallet, it looks exactly like a top-up, and no money moved.
 *                At go-live these outnumbered real payments 62 to 3.
 *   FREE CREDIT  coupons, and top-ups with no payment reference at all
 *                (staff grants). Credit, not revenue.
 *   WALLET SPEND usage / setup / recurring / purchase rows: credit consumed
 *                from a balance that mixes all three of the above.
 *
 * Summing "topups" without this split reported $24,434 of payments on a
 * platform that had received $25. The classification lives here so every
 * view on the page makes the same call.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

export type PaymentMethod =
  | "card"
  | "card_test"
  | "crypto"
  | "manual"
  | "coupon"
  | "wallet";

export const METHOD_LABEL: Record<PaymentMethod, string> = {
  card: "Card (Stripe)",
  card_test: "Card — Stripe TEST mode",
  crypto: "Crypto (ZX)",
  manual: "Manual credit",
  coupon: "Coupon",
  wallet: "From wallet",
};

export type LedgerRow = {
  id: string;
  user_id: string | null;
  type: string;
  status: string;
  service_type: string | null;
  service_id: string | null;
  amount: string | number;
  currency: string | null;
  description: string | null;
  balance_after: string | number | null;
  created_at: string;
  completed_at: string | null;
  stripe_session_id: string | null;
  stripe_payment_intent: string | null;
  stripe_invoice_id: string | null;
  receipt_url: string | null;
  metadata: Record<string, unknown> | null;
};

export const LEDGER_COLUMNS =
  "id, user_id, type, status, service_type, service_id, amount, currency, description, balance_after, created_at, completed_at, stripe_session_id, stripe_payment_intent, stripe_invoice_id, receipt_url, metadata";

/** Which money a ledger row represents. One rule, used by every view. */
export function methodOf(t: {
  type: string;
  stripe_session_id: string | null;
  stripe_payment_intent?: string | null;
  stripe_invoice_id?: string | null;
}): PaymentMethod {
  const s = t.stripe_session_id ?? "";
  if (t.type === "coupon") return "coupon";
  if (s.startsWith("cs_test_")) return "card_test";
  if (s.startsWith("zx_")) return "crypto";
  if (s.startsWith("cs_") || t.stripe_payment_intent || t.stripe_invoice_id) return "card";
  if (t.type === "topup") return "manual";
  return "wallet";
}

/** True only for money that actually arrived from outside the platform. */
export function isCash(method: PaymentMethod): boolean {
  return method === "card" || method === "crypto";
}

/**
 * Stripe dashboard link for a row, in the right mode. A test-mode payment
 * opened in the live dashboard is a 404 that reads like a missing payment.
 */
export function stripeLink(t: {
  stripe_session_id: string | null;
  stripe_payment_intent: string | null;
}): string | null {
  if (!t.stripe_payment_intent) return null;
  const test = (t.stripe_session_id ?? "").startsWith("cs_test_");
  return `https://dashboard.stripe.com/${test ? "test/" : ""}payments/${t.stripe_payment_intent}`;
}

/**
 * A wallet above this is not a customer balance, it is an internal or test
 * account (one holds ~$656M). Summing it into "credit held" makes the figure
 * meaningless, so it is reported separately, by name, never silently dropped.
 */
export const WALLET_OUTLIER_USD = 1_000_000;

/** The ledger is written hourly; older than this means billing has stopped. */
export const LEDGER_STALE_AFTER_HOURS = 3;

/**
 * Read every row a query matches, a page at a time. PostgREST caps a single
 * read at 1000 rows server-side, so a plain .limit(50000) silently returns
 * 1000 and every total built on it is wrong. Truncation is reported, never
 * hidden.
 */
export async function readAll<T>(
  page: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>,
  maxRows = 100_000,
): Promise<{ rows: T[]; truncated: boolean; error: string | null }> {
  const rows: T[] = [];
  const size = 1000;
  for (let from = 0; from < maxRows; from += size) {
    const { data, error } = await page(from, from + size - 1);
    if (error) return { rows, truncated: false, error: error.message };
    const batch = (data ?? []) as T[];
    rows.push(...batch);
    if (batch.length < size) return { rows, truncated: false, error: null };
  }
  return { rows, truncated: true, error: null };
}

export type Person = { id: string; email: string | null; name: string | null };

/** user id -> email and display name, for every account. */
export async function userDirectory(
  supabase: SupabaseClient,
): Promise<Map<string, Person>> {
  const out = new Map<string, Person>();
  for (let page = 1; page <= 50; page++) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) break;
    for (const u of data.users) out.set(u.id, { id: u.id, email: u.email ?? null, name: null });
    if (data.users.length < 1000) break;
  }
  const { data: profiles } = await supabase
    .from("user_profiles")
    .select("id, display_name, username");
  for (const p of (profiles ?? []) as { id: string; display_name: string | null; username: string | null }[]) {
    const e = out.get(p.id) ?? { id: p.id, email: null, name: null };
    e.name = p.display_name || p.username || null;
    out.set(p.id, e);
  }
  return out;
}

export const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export const round2 = (n: number) => Math.round(n * 100) / 100;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const billingSchema = (supabase: SupabaseClient) => (supabase as any).schema("billing");
