"use client";

// Recurring Stripe top-ups and domain purchases.

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { RefreshCw } from "lucide-react";
import api from "@/lib/axios/axios";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@admin/components/page-header";
import { BillingTabs, MONO, StatusText, usd, when } from "@admin/components/billing/billing-tabs";

type Sub = {
  id: string;
  userId: string;
  email: string | null;
  name: string | null;
  stripeSubscriptionId: string | null;
  amount: number;
  currency: string;
  interval: string;
  status: string;
  cancelAtPeriodEnd: boolean;
  canceledAt: string | null;
  createdAt: string;
};

type Domain = {
  id: string;
  userId: string | null;
  email: string | null;
  name: string | null;
  domain: string;
  status: string;
  purchasePrice: number | null;
  renewalPrice: number | null;
  currency: string;
  provider: string | null;
  lastError: string | null;
  createdAt: string;
};

type Feed = {
  subscriptions: { error: string | null; rows: Sub[] };
  domains: { error: string | null; rows: Domain[] };
};

export function BillingSubscriptionsView() {
  const [feed, setFeed] = useState<Feed | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.get<Feed>("/admin/billing/subscriptions");
      setFeed(res.data);
      setError(null);
    } catch (e) {
      const msg = (e as { response?: { data?: { error?: string } } })?.response?.data?.error;
      setError(msg || "Could not load subscriptions");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const domains = feed?.domains.rows ?? [];
  const domainsDone = domains.filter((d) => d.status === "completed");

  return (
    <div>
      <PageHeader
        title="Subscriptions & purchases"
        description="Recurring Stripe top-ups and domain purchases."
        actions={
          <Button variant="ghost" size="sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </Button>
        }
      />
      <BillingTabs />

      {error && (
        <p className="mb-3 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">{error}</p>
      )}

      <h2 className="mb-2 text-[13px] font-semibold">Recurring top-ups</h2>
      {feed?.subscriptions.error && <p className="mb-2 text-[12px] text-red-300">{feed.subscriptions.error}</p>}
      <div className="mb-6 overflow-x-auto rounded-md border border-white/[0.06]">
        <table className="w-full text-[12.5px]">
          <thead className="bg-white/[0.02] text-left text-muted-foreground">
            <tr className="border-b border-white/[0.06]">
              <th className="px-3 py-2 font-medium">Customer</th>
              <th className="px-3 py-2 text-right font-medium">Amount</th>
              <th className="px-3 py-2 font-medium">Every</th>
              <th className="px-3 py-2 font-medium">Status</th>
              <th className="px-3 py-2 font-medium">Started</th>
              <th className="px-3 py-2 font-medium">Stripe subscription</th>
            </tr>
          </thead>
          <tbody>
            {!loading && (feed?.subscriptions.rows.length ?? 0) === 0 && (
              <tr>
                <td colSpan={6} className="py-8 text-center text-muted-foreground">No recurring top-ups.</td>
              </tr>
            )}
            {feed?.subscriptions.rows.map((s) => (
              <tr key={s.id} className="border-b border-white/[0.04]">
                <td className="max-w-[260px] px-3 py-2">
                  <Link href={`/billing/ledger?user=${encodeURIComponent(s.email ?? s.userId)}`} className="block truncate hover:underline">
                    {s.email ?? s.userId}
                  </Link>
                </td>
                <td className="px-3 py-2 text-right tabular-nums">{usd(s.amount, 2)} {s.currency !== "USD" ? s.currency : ""}</td>
                <td className="px-3 py-2">{s.interval}</td>
                <td className="px-3 py-2">
                  <StatusText status={s.status} />
                  {s.cancelAtPeriodEnd && <span className="ml-1 text-[11px] text-amber-300">· cancels at period end</span>}
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">{when(s.createdAt)}</td>
                <td className="px-3 py-2">
                  {s.stripeSubscriptionId ? (
                    <a
                      href={`https://dashboard.stripe.com/subscriptions/${s.stripeSubscriptionId}`}
                      target="_blank"
                      rel="noreferrer"
                      className={`text-[11px] text-[#7fb3f0] hover:underline ${MONO}`}
                    >
                      {s.stripeSubscriptionId}
                    </a>
                  ) : (
                    <span className="text-muted-foreground/50">—</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h2 className="mb-2 text-[13px] font-semibold">
        Domain purchases
        <span className="ml-2 text-[12px] font-normal text-muted-foreground">
          {domainsDone.length} completed · {domains.length - domainsDone.length} not completed ·{" "}
          {usd(domainsDone.reduce((s, d) => s + (d.purchasePrice ?? 0), 0), 2)} purchase value
        </span>
      </h2>
      {feed?.domains.error && <p className="mb-2 text-[12px] text-red-300">{feed.domains.error}</p>}
      <div className="overflow-x-auto rounded-md border border-white/[0.06]">
        <table className="w-full text-[12.5px]">
          <thead className="bg-white/[0.02] text-left text-muted-foreground">
            <tr className="border-b border-white/[0.06]">
              <th className="px-3 py-2 font-medium">Domain</th>
              <th className="px-3 py-2 font-medium">Customer</th>
              <th className="px-3 py-2 font-medium">Status</th>
              <th className="px-3 py-2 text-right font-medium">Price</th>
              <th className="px-3 py-2 text-right font-medium">Renewal</th>
              <th className="px-3 py-2 font-medium">Registrar</th>
              <th className="px-3 py-2 font-medium">When</th>
            </tr>
          </thead>
          <tbody>
            {!loading && domains.length === 0 && (
              <tr>
                <td colSpan={7} className="py-8 text-center text-muted-foreground">No domain purchases.</td>
              </tr>
            )}
            {domains.map((d) => (
              <tr key={d.id} className="border-b border-white/[0.04]" title={d.lastError ?? undefined}>
                <td className={`px-3 py-2 ${MONO}`}>{d.domain}</td>
                <td className="max-w-[220px] truncate px-3 py-2">{d.email ?? d.userId ?? "—"}</td>
                <td className="px-3 py-2">
                  <StatusText status={d.status} />
                  {d.lastError && d.status !== "completed" && (
                    <div className="max-w-[260px] truncate text-[11px] text-red-300/80">{d.lastError}</div>
                  )}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">{usd(d.purchasePrice, 2)}</td>
                <td className="px-3 py-2 text-right tabular-nums text-muted-foreground">{usd(d.renewalPrice, 2)}</td>
                <td className="px-3 py-2 text-muted-foreground">{d.provider ?? "—"}</td>
                <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">{when(d.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
