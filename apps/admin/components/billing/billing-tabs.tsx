"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { CreditCard, LayoutDashboard, Repeat, ScrollText, Users } from "lucide-react";

/** Shared sub-navigation for Billing & Payments. */
const TABS = [
  { href: "/billing", label: "Overview", icon: LayoutDashboard },
  { href: "/billing/payments", label: "Payments", icon: CreditCard },
  { href: "/billing/customers", label: "Customers", icon: Users },
  { href: "/billing/ledger", label: "Ledger", icon: ScrollText },
  { href: "/billing/subscriptions", label: "Subscriptions & purchases", icon: Repeat },
] as const;

export function BillingTabs() {
  const pathname = usePathname();
  return (
    <div className="mb-5 flex gap-1 overflow-x-auto border-b border-border">
      {TABS.map((t) => {
        const Icon = t.icon;
        const active =
          t.href === "/billing" ? pathname === "/billing" : pathname.startsWith(t.href);
        return (
          <Link
            key={t.href}
            href={t.href}
            className={`relative inline-flex shrink-0 items-center gap-2 whitespace-nowrap px-3 py-2.5 text-[13px] font-medium transition-colors ${
              active ? "text-foreground" : "text-muted-foreground hover:text-foreground"
            }`}
          >
            <Icon className="h-3.5 w-3.5" />
            {t.label}
            {active && (
              <span className="absolute inset-x-2 -bottom-px h-0.5 rounded-full bg-[#3987e5]" />
            )}
          </Link>
        );
      })}
    </div>
  );
}

/** USD, with sub-cent precision kept where it exists (hourly rows). */
export const usd = (v: number | null | undefined, digits?: number) => {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  const d = digits ?? (v !== 0 && Math.abs(v) < 1 ? 4 : 2);
  return `$${v.toLocaleString("en-US", { minimumFractionDigits: Math.min(2, d), maximumFractionDigits: d })}`;
};

export const when = (iso: string | null | undefined) =>
  iso
    ? new Date(iso).toLocaleString("en-US", {
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "—";

export const MONO = "font-[var(--font-geist-mono),ui-monospace,monospace]";

const METHOD_TONE: Record<string, string> = {
  card: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300",
  crypto: "border-sky-500/40 bg-sky-500/10 text-sky-300",
  card_test: "border-amber-500/50 bg-amber-500/10 text-amber-300",
  manual: "border-purple-500/40 bg-purple-500/10 text-purple-300",
  coupon: "border-purple-500/40 bg-purple-500/10 text-purple-300",
  wallet: "border-white/[0.15] bg-white/[0.04] text-white/60",
};

export function MethodChip({ method, label }: { method: string; label: string }) {
  return (
    <span
      className={`inline-flex whitespace-nowrap rounded border px-1.5 py-0.5 text-[10.5px] ${METHOD_TONE[method] ?? METHOD_TONE.wallet}`}
      title={
        method === "card_test"
          ? "Stripe TEST mode. It credited a wallet, but no money moved. Not revenue."
          : method === "manual"
            ? "Credit added with no payment reference — a staff grant, not a payment."
            : undefined
      }
    >
      {label}
    </span>
  );
}

const STATUS_TONE: Record<string, string> = {
  completed: "text-emerald-300",
  pending: "text-amber-300",
  failed: "text-red-300",
  active: "text-emerald-300",
  canceled: "text-white/50",
  cancelled: "text-white/50",
};

export function StatusText({ status }: { status: string }) {
  return <span className={`text-[12px] ${STATUS_TONE[status] ?? "text-muted-foreground"}`}>{status}</span>;
}
