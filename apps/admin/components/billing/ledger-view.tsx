"use client";

// The billing ledger, paged on the server so every row is reachable.
// "payments" mode is the same table narrowed to money in and credit grants:
// card, crypto, staff credit, coupons, refunds and purchases.

import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { ChevronDown, ChevronRight, Download, ExternalLink, RefreshCw, Search } from "lucide-react";
import api from "@/lib/axios/axios";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { PageHeader } from "@admin/components/page-header";
import {
  BillingTabs,
  MONO,
  MethodChip,
  StatusText,
  usd,
  when,
} from "@admin/components/billing/billing-tabs";

type Row = {
  id: string;
  at: string;
  completedAt: string | null;
  userId: string | null;
  email: string | null;
  name: string | null;
  type: string;
  status: string;
  service: string | null;
  serviceId: string | null;
  amount: number;
  currency: string;
  balanceAfter: number | null;
  description: string | null;
  method: string;
  methodLabel: string;
  sessionId: string | null;
  paymentIntent: string | null;
  invoiceId: string | null;
  receiptUrl: string | null;
  stripeUrl: string | null;
  metadata: Record<string, unknown> | null;
};

type Feed = { rows: Row[]; total: number; page: number; pageSize: number };

const ANY = "any";

export function BillingLedgerView({ mode }: { mode: "payments" | "ledger" }) {
  const params = useSearchParams();
  const [method, setMethod] = useState(params.get("method") ?? ANY);
  const [type, setType] = useState(params.get("type") ?? ANY);
  const [status, setStatus] = useState(params.get("status") ?? ANY);
  const [service, setService] = useState(params.get("service") ?? ANY);
  const [user, setUser] = useState(params.get("user") ?? "");
  const [q, setQ] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [page, setPage] = useState(1);
  const [feed, setFeed] = useState<Feed | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  const query = useMemo(() => {
    const p: Record<string, string> = {};
    if (mode === "payments") p.kind = "payments";
    if (method !== ANY) p.method = method;
    if (type !== ANY) p.type = type;
    if (status !== ANY) p.status = status;
    if (service !== ANY) p.service = service;
    if (user.trim()) p.user = user.trim();
    if (q.trim()) p.q = q.trim();
    if (from) p.from = from;
    if (to) p.to = to;
    return p;
  }, [mode, method, type, status, service, user, q, from, to]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.get<Feed>("/admin/billing/ledger", {
        params: { ...query, page, pageSize: 50 },
      });
      setFeed(res.data);
      setError(null);
    } catch (e) {
      const msg = (e as { response?: { data?: { error?: string } } })?.response?.data?.error;
      setError(msg || "Could not load the ledger");
    } finally {
      setLoading(false);
    }
  }, [query, page]);

  // Typing in the search boxes should not fire a request per keystroke.
  useEffect(() => {
    const t = setTimeout(() => void load(), 250);
    return () => clearTimeout(t);
  }, [load]);

  useEffect(() => {
    setPage(1);
  }, [query]);

  const exportHref = `/api/admin/billing/ledger?${new URLSearchParams({ ...query, format: "csv" }).toString()}`;
  const pages = feed ? Math.max(1, Math.ceil(feed.total / feed.pageSize)) : 1;
  const pageSum = (feed?.rows ?? []).reduce((s, r) => s + r.amount, 0);

  const sel = (
    value: string,
    set: (v: string) => void,
    placeholder: string,
    options: [string, string][],
    w = "w-40",
  ) => (
    <Select value={value} onValueChange={set}>
      <SelectTrigger className={`h-9 ${w} text-[12.5px]`}>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={ANY}>{placeholder}</SelectItem>
        {options.map(([v, l]) => (
          <SelectItem key={v} value={v}>
            {l}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );

  return (
    <div>
      <PageHeader
        title={mode === "payments" ? "Payments" : "Ledger"}
        description={
          mode === "payments"
            ? "Every top-up, crypto deposit, staff credit, coupon, refund and purchase — with receipts and Stripe references."
            : "Every row in the billing ledger: payments, hourly usage charges, unpaid shortfalls, refunds."
        }
        actions={
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" asChild>
              <a href={exportHref}>
                <Download className="mr-1.5 h-3.5 w-3.5" />
                Export CSV
              </a>
            </Button>
            <Button variant="ghost" size="sm" onClick={() => void load()} disabled={loading}>
              <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              Refresh
            </Button>
          </div>
        }
      />
      <BillingTabs />

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="relative min-w-[200px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={user}
            onChange={(e) => setUser(e.target.value)}
            placeholder="Customer email or name"
            className="h-9 pl-8 text-[12.5px]"
          />
        </div>
        <Input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Description, Stripe or service id"
          className="h-9 w-56 text-[12.5px]"
        />
        {sel(method, setMethod, "Any method", [
          ["card", "Card (Stripe live)"],
          ["crypto", "Crypto (ZX)"],
          ["card_test", "Stripe TEST mode"],
          ["manual", "Manual credit"],
          ["coupon", "Coupon"],
          ...(mode === "ledger" ? ([["wallet", "From wallet"]] as [string, string][]) : []),
        ])}
        {sel(
          type,
          setType,
          "Any type",
          (mode === "payments"
            ? ["topup", "refund", "coupon", "purchase"]
            : ["topup", "usage", "setup", "recurring", "purchase", "refund", "coupon"]
          ).map((t) => [t, t]),
          "w-32",
        )}
        {sel(status, setStatus, "Any status", [
          ["completed", "completed"],
          ["pending", "pending"],
          ["failed", "failed / unpaid"],
        ], "w-36")}
        {mode === "ledger" &&
          sel(
            service,
            setService,
            "Any service",
            ["inference", "compute", "platform_apps", "gpu_pod", "gpu_volume", "objectspace", "game_server", "domain", "kubernetes", "database"].map((s) => [s, s]),
            "w-36",
          )}
        <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="h-9 w-[140px] text-[12px]" title="From" />
        <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="h-9 w-[140px] text-[12px]" title="To" />
      </div>

      {error && (
        <p className="mb-3 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300">{error}</p>
      )}

      <div className="overflow-x-auto rounded-md border border-white/[0.06]">
        <table className="w-full text-[12.5px]">
          <thead className="bg-white/[0.02] text-left text-muted-foreground">
            <tr className="border-b border-white/[0.06]">
              <th className="w-6 px-2 py-2" />
              <th className="px-3 py-2 font-medium">When</th>
              <th className="px-3 py-2 font-medium">Customer</th>
              <th className="px-3 py-2 font-medium">Type</th>
              <th className="px-3 py-2 font-medium">Method</th>
              <th className="px-3 py-2 font-medium">Service</th>
              <th className="px-3 py-2 font-medium">Status</th>
              <th className="px-3 py-2 text-right font-medium">Amount</th>
              <th className="px-3 py-2 text-right font-medium">Balance after</th>
              <th className="px-3 py-2 font-medium">Receipt</th>
            </tr>
          </thead>
          <tbody>
            {!loading && (feed?.rows.length ?? 0) === 0 && (
              <tr>
                <td colSpan={10} className="py-10 text-center text-muted-foreground">
                  No rows match.
                </td>
              </tr>
            )}
            {feed?.rows.map((r) => {
              const isOpen = open === r.id;
              return (
                <Fragment key={r.id}>
                  <tr
                    className={`cursor-pointer border-b border-white/[0.04] hover:bg-white/[0.02] ${loading ? "opacity-60" : ""}`}
                    onClick={() => setOpen(isOpen ? null : r.id)}
                  >
                    <td className="px-2 py-2 text-muted-foreground">
                      {isOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">{when(r.at)}</td>
                    <td className="max-w-[220px] px-3 py-2">
                      {r.userId ? (
                        <Link
                          href={`/users/${r.userId}`}
                          className="block truncate hover:underline"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {r.email ?? r.name ?? r.userId}
                        </Link>
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </td>
                    <td className="px-3 py-2">{r.type}</td>
                    <td className="px-3 py-2">
                      <MethodChip method={r.method} label={r.methodLabel} />
                    </td>
                    <td className="px-3 py-2 text-muted-foreground">{r.service ?? "—"}</td>
                    <td className="px-3 py-2">
                      <StatusText status={r.status} />
                    </td>
                    <td
                      className={`whitespace-nowrap px-3 py-2 text-right tabular-nums ${
                        r.status === "failed" ? "text-red-300" : r.type === "refund" ? "text-amber-300" : ""
                      }`}
                    >
                      {usd(r.amount)}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums text-muted-foreground">
                      {usd(r.balanceAfter)}
                    </td>
                    <td className="px-3 py-2">
                      {r.receiptUrl ? (
                        <a
                          href={r.receiptUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-[#7fb3f0] hover:underline"
                          onClick={(e) => e.stopPropagation()}
                        >
                          Receipt <ExternalLink className="h-3 w-3" />
                        </a>
                      ) : (
                        <span className="text-muted-foreground/50">—</span>
                      )}
                    </td>
                  </tr>
                  {isOpen && (
                    <tr className="border-b border-white/[0.04] bg-white/[0.015]">
                      <td />
                      <td colSpan={9} className="px-3 py-3">
                        <dl className="grid gap-x-6 gap-y-1.5 text-[12px] sm:grid-cols-2 lg:grid-cols-3">
                          <Detail k="Description" v={r.description} />
                          <Detail k="Customer" v={[r.name, r.email].filter(Boolean).join(" · ") || r.userId} />
                          <Detail k="Completed" v={when(r.completedAt)} />
                          <Detail k="Service id" v={r.serviceId} mono />
                          <Detail k={r.method === "crypto" ? "ZX payment" : "Stripe session"} v={r.sessionId} mono />
                          <Detail k="Payment intent" v={r.paymentIntent} mono />
                          <Detail k="Invoice" v={r.invoiceId} mono />
                          <Detail k="Ledger row" v={r.id} mono />
                          <Detail k="Currency" v={r.currency} />
                        </dl>
                        <div className="mt-2 flex flex-wrap gap-3 text-[12px]">
                          {r.stripeUrl && (
                            <a href={r.stripeUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[#7fb3f0] hover:underline">
                              Open in Stripe <ExternalLink className="h-3 w-3" />
                            </a>
                          )}
                          {r.receiptUrl && (
                            <a href={r.receiptUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[#7fb3f0] hover:underline">
                              Customer receipt <ExternalLink className="h-3 w-3" />
                            </a>
                          )}
                          {r.userId && (
                            <Link href={`/billing/ledger?user=${encodeURIComponent(r.email ?? r.userId)}`} className="text-[#7fb3f0] hover:underline">
                              All of this customer&apos;s billing
                            </Link>
                          )}
                        </div>
                        {r.metadata && Object.keys(r.metadata).length > 0 && (
                          <pre className={`mt-2 max-h-40 overflow-auto rounded bg-black/30 p-2 text-[11px] text-muted-foreground ${MONO}`}>
                            {JSON.stringify(r.metadata, null, 2)}
                          </pre>
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[12px] text-muted-foreground">
        <span>
          {feed ? `${feed.total.toLocaleString()} row${feed.total === 1 ? "" : "s"}` : "—"}
          {feed && feed.rows.length > 0 && ` · this page sums to ${usd(pageSum, 2)}`}
        </span>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" disabled={page <= 1 || loading} onClick={() => setPage((p) => p - 1)}>
            Previous
          </Button>
          <span>
            Page {page} of {pages}
          </span>
          <Button variant="outline" size="sm" disabled={page >= pages || loading} onClick={() => setPage((p) => p + 1)}>
            Next
          </Button>
        </div>
      </div>
    </div>
  );
}

function Detail({ k, v, mono }: { k: string; v: string | null | undefined; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-[10.5px] uppercase tracking-wide text-muted-foreground/70">{k}</dt>
      <dd className={`truncate ${mono ? MONO : ""}`} title={v ?? undefined}>
        {v || "—"}
      </dd>
    </div>
  );
}
