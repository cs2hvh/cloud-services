"use client";

// One row per customer: what they actually paid, what they were given,
// what they spent from their wallet, and what they still owe.

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Ban, ExternalLink, KeyRound, RefreshCw, Search, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import api from "@/lib/axios/axios";
import { useConfirm } from "@/components/ui/confirm";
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
import { BillingTabs, MONO, usd, when } from "@admin/components/billing/billing-tabs";

type Customer = {
  userId: string;
  email: string | null;
  name: string | null;
  balanceUsd: number | null;
  balanceOutlier: boolean;
  stripeCustomerId: string | null;
  paidUsd: number;
  payments: number;
  freeCreditUsd: number;
  testCreditUsd: number;
  spentUsd: number;
  unpaidUsd: number;
  refundedUsd: number;
  activeSubscriptions: number;
  lastPaymentAt: string | null;
  lastActivityAt: string | null;
  /** Null when the AI account state could not be read. */
  ai: { hasAccount: boolean; liveKeys: number; blocked: boolean } | null;
};

export function BillingCustomersView() {
  const [rows, setRows] = useState<Customer[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [view, setView] = useState("all");
  const [busy, setBusy] = useState<string | null>(null);
  const confirm = useConfirm();

  const act = async (r: Customer, action: "block" | "unblock" | "revoke_keys") => {
    const who = r.email ?? r.userId;
    const copy = {
      block: {
        title: `Block AI access for ${who}?`,
        description:
          "Sets their AI account's spending cap to $0, so every API request is refused. Their keys, balance and history are kept, and you can unblock at any time. Takes effect within about a minute.",
        confirmText: "Block",
      },
      unblock: {
        title: `Unblock AI access for ${who}?`,
        description:
          "Removes the $0 cap we set. Any cap they set themselves is left alone. With balance checks off, an empty wallet can spend again once unblocked.",
        confirmText: "Unblock",
      },
      revoke_keys: {
        title: `Revoke all ${r.ai?.liveKeys ?? ""} API keys for ${who}?`,
        description:
          "Every key stops working within about a minute and cannot be restored — they would have to create new ones. To stop new keys being used as well, block the account too.",
        confirmText: "Revoke keys",
      },
    }[action];
    if (!(await confirm({ ...copy, danger: action !== "unblock" }))) return;
    setBusy(r.userId);
    try {
      const res = await api.post<{ changed: number }>(
        `/admin/billing/customers/${r.userId}/ai-access`,
        { action },
      );
      toast.success(
        action === "revoke_keys"
          ? `${res.data.changed} key(s) revoked for ${who}`
          : action === "block"
            ? `AI access blocked for ${who}`
            : `AI access unblocked for ${who}`,
      );
      await load();
    } catch (e) {
      const msg = (e as { response?: { data?: { error?: string } } })?.response?.data?.error;
      toast.error(msg || "That did not work");
    } finally {
      setBusy(null);
    }
  };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.get<{ rows: Customer[]; truncated: boolean }>("/admin/billing/customers");
      setRows(res.data.rows);
      setTruncated(res.data.truncated);
      setError(null);
    } catch (e) {
      const msg = (e as { response?: { data?: { error?: string } } })?.response?.data?.error;
      setError(msg || "Could not load customers");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const shown = useMemo(() => {
    const s = search.trim().toLowerCase();
    return rows.filter((r) => {
      if (view === "owing" && r.unpaidUsd <= 0) return false;
      if (view === "paying" && r.paidUsd <= 0) return false;
      if (view === "free" && !(r.paidUsd <= 0 && (r.freeCreditUsd > 0 || r.testCreditUsd > 0))) return false;
      if (view === "exposed" && !(r.ai && !r.ai.blocked && r.ai.liveKeys > 0 && (r.balanceUsd ?? 0) <= 0)) return false;
      if (s && !`${r.email ?? ""} ${r.name ?? ""} ${r.userId}`.toLowerCase().includes(s)) return false;
      return true;
    });
  }, [rows, search, view]);

  const owing = rows.filter((r) => r.unpaidUsd > 0);

  return (
    <div>
      <PageHeader
        title="Customers"
        description="Per customer: cash paid, free credit given, wallet spend and what is still owed."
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

      {owing.length > 0 && (
        <p className="mb-3 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-[12.5px] text-red-200">
          <strong>
            {owing.length} customer{owing.length === 1 ? "" : "s"} owe{owing.length === 1 ? "s" : ""}{" "}
            {usd(owing.reduce((s, r) => s + r.unpaidUsd, 0), 2)}
          </strong>{" "}
          — usage their balance could not cover. Listed first.
        </p>
      )}

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="relative min-w-[220px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search customer"
            className="h-9 pl-8 text-[12.5px]"
          />
        </div>
        <Select value={view} onValueChange={setView}>
          <SelectTrigger className="h-9 w-52 text-[12.5px]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All customers</SelectItem>
            <SelectItem value="owing">Owe money</SelectItem>
            <SelectItem value="paying">Have paid cash</SelectItem>
            <SelectItem value="free">Only free / test credit</SelectItem>
            <SelectItem value="exposed">Live AI keys, no money</SelectItem>
          </SelectContent>
        </Select>
        <span className="text-[12px] text-muted-foreground">
          {shown.length} of {rows.length}
        </span>
      </div>

      <div className="overflow-x-auto rounded-md border border-white/[0.06]">
        <table className="w-full text-[12.5px]">
          <thead className="bg-white/[0.02] text-left text-muted-foreground">
            <tr className="border-b border-white/[0.06]">
              <th className="px-3 py-2 font-medium">Customer</th>
              <th className="px-3 py-2 text-right font-medium" title="Live card and completed crypto only">Paid (cash)</th>
              <th className="px-3 py-2 text-right font-medium" title="Coupons and staff credit">Free credit</th>
              <th className="px-3 py-2 text-right font-medium" title="Stripe TEST-mode top-ups: credited, no money moved">Test credit</th>
              <th className="px-3 py-2 text-right font-medium" title="Charged against the wallet — paid and free credit mixed">Wallet spend</th>
              <th className="px-3 py-2 text-right font-medium">Unpaid</th>
              <th className="px-3 py-2 text-right font-medium">Balance</th>
              <th className="px-3 py-2 font-medium">Last payment</th>
              <th className="px-3 py-2 font-medium">Stripe</th>
              <th className="px-3 py-2 font-medium" title="AI API access: live keys, and whether we have blocked the account">AI access</th>
            </tr>
          </thead>
          <tbody>
            {!loading && shown.length === 0 && (
              <tr>
                <td colSpan={10} className="py-10 text-center text-muted-foreground">
                  No customers match.
                </td>
              </tr>
            )}
            {shown.map((r) => (
              <tr key={r.userId} className="border-b border-white/[0.04] hover:bg-white/[0.02]">
                <td className="max-w-[260px] px-3 py-2">
                  <Link href={`/billing/ledger?user=${encodeURIComponent(r.email ?? r.userId)}`} className="block truncate hover:underline">
                    {r.email ?? r.userId}
                  </Link>
                  <div className="truncate text-[11px] text-muted-foreground">
                    {r.name ?? ""}
                    {r.activeSubscriptions > 0 && (
                      <span className="ml-1 text-emerald-300/80">
                        · {r.activeSubscriptions} subscription{r.activeSubscriptions === 1 ? "" : "s"}
                      </span>
                    )}
                    <Link href={`/users/${r.userId}`} className="ml-1 underline">
                      profile
                    </Link>
                  </div>
                </td>
                <td className="px-3 py-2 text-right tabular-nums">
                  {r.paidUsd > 0 ? (
                    <span className="text-emerald-300">{usd(r.paidUsd, 2)}</span>
                  ) : (
                    <span className="text-muted-foreground/60">—</span>
                  )}
                  {r.payments > 0 && <div className="text-[10.5px] text-muted-foreground">{r.payments} payment{r.payments === 1 ? "" : "s"}</div>}
                </td>
                <td className="px-3 py-2 text-right tabular-nums text-purple-300/90">
                  {r.freeCreditUsd > 0 ? usd(r.freeCreditUsd, 2) : <span className="text-muted-foreground/60">—</span>}
                </td>
                <td className="px-3 py-2 text-right tabular-nums text-amber-300/90">
                  {r.testCreditUsd > 0 ? usd(r.testCreditUsd, 2) : <span className="text-muted-foreground/60">—</span>}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">{usd(r.spentUsd, 2)}</td>
                <td className="px-3 py-2 text-right tabular-nums">
                  {r.unpaidUsd > 0 ? (
                    <Link href={`/billing/ledger?user=${encodeURIComponent(r.email ?? r.userId)}&status=failed`} className="font-medium text-red-300 hover:underline">
                      {usd(r.unpaidUsd, 2)}
                    </Link>
                  ) : (
                    <span className="text-muted-foreground/60">—</span>
                  )}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">
                  {r.balanceUsd === null ? (
                    <span className="text-muted-foreground/60">no wallet</span>
                  ) : r.balanceOutlier ? (
                    <span className="text-amber-300" title="Internal or test balance — excluded from credit-held totals">
                      {usd(r.balanceUsd, 0)} · internal
                    </span>
                  ) : (
                    usd(r.balanceUsd, 2)
                  )}
                </td>
                <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">{when(r.lastPaymentAt)}</td>
                <td className="px-3 py-2">
                  {r.stripeCustomerId ? (
                    <a
                      href={`https://dashboard.stripe.com/customers/${r.stripeCustomerId}`}
                      target="_blank"
                      rel="noreferrer"
                      className={`inline-flex items-center gap-1 text-[11px] text-[#7fb3f0] hover:underline ${MONO}`}
                    >
                      {r.stripeCustomerId.slice(0, 14)}… <ExternalLink className="h-3 w-3" />
                    </a>
                  ) : (
                    <span className="text-muted-foreground/50">—</span>
                  )}
                </td>
                <td className="px-3 py-2">
                  <AiAccess r={r} busy={busy === r.userId} onAct={act} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-[11.5px] text-muted-foreground">
        AI access changes take effect within about a minute — the AI gateway caches each key for 60 seconds.
      </p>
      {truncated && (
        <p className="mt-2 text-[11.5px] text-amber-300">The ledger exceeded the read limit; figures are a floor.</p>
      )}
    </div>
  );
}

function AiAccess({
  r,
  busy,
  onAct,
}: {
  r: Customer;
  busy: boolean;
  onAct: (r: Customer, action: "block" | "unblock" | "revoke_keys") => void;
}) {
  if (r.ai === null) return <span className="text-[11px] text-muted-foreground" title="Could not read AI account state">?</span>;
  if (!r.ai.hasAccount) return <span className="text-muted-foreground/50">—</span>;
  // Live keys on an empty wallet is the exposure: with balance checks off,
  // those keys can keep spending with nothing behind them.
  const exposed = !r.ai.blocked && r.ai.liveKeys > 0 && (r.balanceUsd ?? 0) <= 0;
  return (
    <div className="flex min-w-[170px] flex-col gap-1">
      <div className="flex items-center gap-1.5 text-[11.5px]">
        {r.ai.blocked ? (
          <span className="inline-flex items-center gap-1 rounded border border-red-500/50 bg-red-500/10 px-1.5 py-0.5 text-red-300">
            <Ban className="h-3 w-3" /> blocked
          </span>
        ) : (
          <span className={exposed ? "text-amber-300" : "text-muted-foreground"}>
            {r.ai.liveKeys} live key{r.ai.liveKeys === 1 ? "" : "s"}
            {exposed && " · no money"}
          </span>
        )}
      </div>
      <div className="flex gap-1">
        {r.ai.blocked ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => onAct(r, "unblock")}
            className="inline-flex items-center gap-1 rounded border border-white/[0.15] px-1.5 py-0.5 text-[10.5px] hover:bg-white/[0.05] disabled:opacity-50"
          >
            <ShieldCheck className="h-3 w-3" /> Unblock
          </button>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={() => onAct(r, "block")}
            className="inline-flex items-center gap-1 rounded border border-red-500/40 px-1.5 py-0.5 text-[10.5px] text-red-300 hover:bg-red-500/10 disabled:opacity-50"
          >
            <Ban className="h-3 w-3" /> Block
          </button>
        )}
        {r.ai.liveKeys > 0 && (
          <button
            type="button"
            disabled={busy}
            onClick={() => onAct(r, "revoke_keys")}
            className="inline-flex items-center gap-1 rounded border border-white/[0.15] px-1.5 py-0.5 text-[10.5px] hover:bg-white/[0.05] disabled:opacity-50"
          >
            <KeyRound className="h-3 w-3" /> Revoke keys
          </button>
        )}
      </div>
    </div>
  );
}
