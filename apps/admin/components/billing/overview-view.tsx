"use client";

// Billing overview. Four kinds of money sit in the same ledger and are
// shown here as four separate things, never summed into one "revenue":
//
//   cash received      live card + crypto - money that actually arrived
//   free credit        coupons, staff grants, Stripe TEST-mode top-ups
//   wallet spend       usage charged against balances (which mix the two)
//   unpaid             usage a balance could not cover - owed, not paid

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  Banknote,
  Clock,
  Gift,
  RefreshCw,
  Repeat,
  Wallet,
  Zap,
} from "lucide-react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import api from "@/lib/axios/axios";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { PageHeader } from "@admin/components/page-header";
import { StatCard } from "@admin/components/stat-card";
import { ChartCard, ChartTooltip } from "@admin/components/chart-card";
import { CHROME, SERIES, axisProps } from "@admin/lib/chart-theme";
import { BillingTabs, usd, when } from "@admin/components/billing/billing-tabs";

type Overview = {
  days: number;
  truncated: boolean;
  cash: {
    allTimeUsd: number;
    windowUsd: number;
    cardUsd: number;
    cryptoUsd: number;
    payments: number;
    payingCustomers: number;
  };
  refunds: { allTimeUsd: number; windowUsd: number };
  freeCredit: { couponUsd: number; manualUsd: number; stripeTestUsd: number; stripeTestRows: number };
  spend: { windowUsd: number; byService: { service: string; usd: number }[] };
  unpaid: { allTimeUsd: number; byService: { service: string; usd: number; rows: number }[] };
  wallets: {
    accounts: number;
    funded: number;
    heldUsd: number;
    outliers: { userId: string; email: string | null; balance: number }[];
    error: string | null;
  };
  pending: { method: string; amount: number; at: string; userId: string | null; email: string | null }[];
  subscriptions: { active: number; total: number; monthlyEquivalentUsd: number };
  freshness: {
    lastLedgerAt: string | null;
    ledgerAgeHours: number | null;
    stale: boolean;
    lastSweepAt: string | null;
  };
  series: { day: string; cash: number; spend: number }[];
};

export function BillingOverviewView() {
  const [data, setData] = useState<Overview | null>(null);
  const [days, setDays] = useState("30");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.get<Overview>("/admin/billing/overview", { params: { days } });
      setData(res.data);
      setError(null);
    } catch (e) {
      const msg = (e as { response?: { data?: { error?: string } } })?.response?.data?.error;
      setError(msg || "Could not load billing");
    } finally {
      setLoading(false);
    }
  }, [days]);

  useEffect(() => {
    void load();
  }, [load]);

  const d = data;
  const freeTotal = d ? d.freeCredit.couponUsd + d.freeCredit.manualUsd + d.freeCredit.stripeTestUsd : 0;

  return (
    <div>
      <PageHeader
        title="Billing & Payments"
        description="Money in, credit granted, wallet spend and what is owed — kept apart, because they are not the same kind of money."
        actions={
          <div className="flex items-center gap-2">
            <Select value={days} onValueChange={setDays}>
              <SelectTrigger className="h-9 w-[130px] text-[13px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="7">Last 7 days</SelectItem>
                <SelectItem value="30">Last 30 days</SelectItem>
                <SelectItem value="90">Last 90 days</SelectItem>
                <SelectItem value="365">Last 365 days</SelectItem>
              </SelectContent>
            </Select>
            <Button variant="ghost" size="sm" onClick={() => void load()} disabled={loading}>
              <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              Refresh
            </Button>
          </div>
        }
      />
      <BillingTabs />

      {error && (
        <p className="mb-4 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">
          {error}
        </p>
      )}

      {/* Billing writes the ledger every hour. Silence is the failure that
          looks like a quiet day, so it leads when it happens. */}
      {d?.freshness.stale && (
        <div className="mb-4 flex items-start gap-2 rounded-md border border-red-500/50 bg-red-500/10 px-3 py-2 text-[12.5px] text-red-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            <strong>No ledger activity for {d.freshness.ledgerAgeHours ?? "?"} hours</strong> — last
            row {when(d.freshness.lastLedgerAt)}. Billing writes every hour, so services are running
            unbilled or the billing run has stopped
            {d.freshness.lastSweepAt ? ` (last billing run ${when(d.freshness.lastSweepAt)})` : ""}.
          </span>
        </div>
      )}

      {d && d.freeCredit.stripeTestRows > 0 && (
        <div className="mb-4 flex items-start gap-2 rounded-md border border-amber-500/50 bg-amber-500/10 px-3 py-2 text-[12.5px] text-amber-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            <strong>
              {d.freeCredit.stripeTestRows} top-ups worth {usd(d.freeCredit.stripeTestUsd)} were Stripe
              TEST-mode payments
            </strong>{" "}
            — they credited real wallets but no money moved. They are counted as free credit here,
            never as cash. Wallet spend paid from them is not revenue either.{" "}
            <Link href="/billing/payments?method=card_test" className="underline">
              See them
            </Link>
            .
          </span>
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <StatCard
          label="Cash received"
          value={d ? usd(d.cash.allTimeUsd, 2) : "—"}
          icon={Banknote}
          tone="good"
          hint={
            d
              ? `all time · ${d.cash.payments} payment${d.cash.payments === 1 ? "" : "s"} from ${d.cash.payingCustomers} customer${d.cash.payingCustomers === 1 ? "" : "s"}`
              : undefined
          }
        />
        <StatCard
          label={`Cash · last ${days}d`}
          value={d ? usd(d.cash.windowUsd, 2) : "—"}
          icon={Banknote}
          hint={d ? `card ${usd(d.cash.cardUsd, 2)} · crypto ${usd(d.cash.cryptoUsd, 2)} all time` : undefined}
        />
        <StatCard
          label="Free credit granted"
          value={d ? usd(freeTotal, 2) : "—"}
          icon={Gift}
          hint={
            d
              ? `coupons ${usd(d.freeCredit.couponUsd, 2)} · staff ${usd(d.freeCredit.manualUsd, 2)} · Stripe test ${usd(d.freeCredit.stripeTestUsd, 2)}`
              : undefined
          }
        />
        <StatCard
          label={`Wallet spend · ${days}d`}
          value={d ? usd(d.spend.windowUsd, 2) : "—"}
          icon={Zap}
          hint="charged against balances — paid and free credit mixed"
        />
        <StatCard
          label="Unpaid usage"
          value={d ? usd(d.unpaid.allTimeUsd, 2) : "—"}
          icon={AlertTriangle}
          tone={d && d.unpaid.allTimeUsd > 0 ? "critical" : undefined}
          hint="all time · a balance could not cover it"
        />
        <StatCard
          label="Credit held in wallets"
          value={d ? usd(d.wallets.heldUsd, 2) : "—"}
          icon={Wallet}
          hint={
            d
              ? `${d.wallets.funded} of ${d.wallets.accounts} wallets funded${
                  d.wallets.outliers.length ? ` · ${d.wallets.outliers.length} internal excluded` : ""
                }`
              : undefined
          }
        />
      </div>

      {d && d.wallets.outliers.length > 0 && (
        <p className="mt-2 text-[11.5px] text-muted-foreground">
          Excluded from credit held as internal or test balances:{" "}
          {d.wallets.outliers.map((o) => `${o.email ?? o.userId} (${usd(o.balance, 0)})`).join(", ")}.
        </p>
      )}

      <div className="mt-4 grid gap-4 lg:grid-cols-3">
        <ChartCard
          className="lg:col-span-2"
          title="Cash received vs wallet spend"
          subtitle={`USD per day, last ${days} days`}
        >
          <div className="h-56">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={d?.series ?? []} margin={{ top: 4, right: 4, left: -8, bottom: 0 }}>
                <CartesianGrid vertical={false} stroke={CHROME.grid} />
                <XAxis dataKey="day" {...axisProps} interval="preserveStartEnd" />
                <YAxis {...axisProps} width={48} />
                <Tooltip
                  content={<ChartTooltip formatter={(v) => usd(Number(v), 2)} />}
                  cursor={{ fill: "rgba(255,255,255,0.04)" }}
                />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                <Bar dataKey="cash" name="Cash received" fill={SERIES[0]} radius={[3, 3, 0, 0]} maxBarSize={18} />
                <Bar dataKey="spend" name="Wallet spend" fill={SERIES[1]} radius={[3, 3, 0, 0]} maxBarSize={18} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </ChartCard>

        <div className="space-y-4">
          <ChartCard title="Wallet spend by service" subtitle={`last ${days} days`}>
            <ServiceList rows={d?.spend.byService ?? []} empty="No spend in this window" />
          </ChartCard>
          <ChartCard title="Unpaid by service" subtitle="all time — chase from Customers">
            <ServiceList
              rows={d?.unpaid.byService ?? []}
              empty="Nothing owed"
              tone="text-red-300"
              href="/billing/customers"
            />
          </ChartCard>
        </div>
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <ChartCard title="Pending payments" subtitle="started, never completed">
          {(d?.pending.length ?? 0) === 0 ? (
            <p className="py-4 text-center text-[12px] text-muted-foreground">None</p>
          ) : (
            <ul className="divide-y divide-white/[0.05] text-[12px]">
              {d?.pending.map((p, i) => (
                <li key={i} className="flex items-center justify-between gap-3 py-2">
                  <span className="truncate">
                    {p.email ?? p.userId ?? "unknown"}{" "}
                    <span className="text-muted-foreground">· {p.method}</span>
                  </span>
                  <span className="shrink-0 text-right">
                    {usd(p.amount, 2)}
                    <span className="ml-2 text-amber-300">
                      <Clock className="mr-1 inline h-3 w-3" />
                      {when(p.at)}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </ChartCard>
        <ChartCard title="Recurring top-ups" subtitle="Stripe subscriptions">
          <div className="flex items-center gap-4 py-2 text-[12.5px]">
            <Repeat className="h-5 w-5 text-muted-foreground" />
            <div>
              <div className="text-lg font-semibold">{d ? d.subscriptions.active : "—"} active</div>
              <div className="text-muted-foreground">
                {d ? `${usd(d.subscriptions.monthlyEquivalentUsd, 2)}/month equivalent · ${d.subscriptions.total} ever created` : ""}
              </div>
            </div>
            <Link href="/billing/subscriptions" className="ml-auto text-[12px] underline">
              View
            </Link>
          </div>
          {d && d.refunds.allTimeUsd > 0 && (
            <p className="border-t border-white/[0.05] pt-2 text-[11.5px] text-muted-foreground">
              Refunds issued all time: {usd(d.refunds.allTimeUsd, 2)}
            </p>
          )}
        </ChartCard>
      </div>

      {d?.truncated && (
        <p className="mt-3 text-[11.5px] text-amber-300">
          The ledger exceeded the read limit; totals above are a floor.
        </p>
      )}
    </div>
  );
}

function ServiceList({
  rows,
  empty,
  tone,
  href,
}: {
  rows: { service: string; usd: number; rows?: number }[];
  empty: string;
  tone?: string;
  href?: string;
}) {
  if (rows.length === 0) {
    return <p className="py-3 text-center text-[12px] text-muted-foreground">{empty}</p>;
  }
  const max = Math.max(...rows.map((r) => r.usd), 0.0001);
  return (
    <ul className="space-y-1.5 text-[12px]">
      {rows.map((r) => (
        <li key={r.service}>
          <div className="flex justify-between">
            <span>{r.service}</span>
            <span className={tone}>
              {usd(r.usd, 2)}
              {r.rows !== undefined && <span className="ml-1 text-muted-foreground">({r.rows})</span>}
            </span>
          </div>
          <div className="mt-0.5 h-1 rounded bg-white/[0.05]">
            <div className="h-1 rounded bg-[#3987e5]/70" style={{ width: `${(r.usd / max) * 100}%` }} />
          </div>
        </li>
      ))}
      {href && (
        <li className="pt-1 text-right">
          <Link href={href} className="text-[11px] underline">
            By customer
          </Link>
        </li>
      )}
    </ul>
  );
}
