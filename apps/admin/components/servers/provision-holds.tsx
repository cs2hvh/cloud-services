"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import api from "@/lib/axios/axios";
import type { Pagination } from "./types";

type Hold = {
  owner_id: string;
  label: string;
  amount: number;
  state: "held" | "review";
  age_minutes: number;
  released_at: string | null;
};
type Report =
  | { available: false; reason: "not_installed" }
  | { available: true; asOf: string; data: Hold[]; pagination: Pagination };

const amount = new Intl.NumberFormat("en-US", {
  style: "currency", currency: "USD", maximumFractionDigits: 6,
});

function age(minutes: number) {
  if (minutes < 60) return minutes + "m";
  if (minutes < 1440) return Math.floor(minutes / 60) + "h " + (minutes % 60) + "m";
  return Math.floor(minutes / 1440) + "d " + Math.floor((minutes % 1440) / 60) + "h";
}

export function HoldRows({ report }: { report: Report | null }) {
  if (!report) return <p role="alert" className="text-sm text-amber-500">Couldn’t verify provisioning holds. Refresh to retry.</p>;
  if (!report.available) return <p className="text-sm text-muted-foreground">Hold diagnostics unavailable. The provisioning journal is not installed in this environment.</p>;
  if (report.pagination.total === 0) return <p className="text-sm text-muted-foreground">No overdue or released holds awaiting review.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead className="text-xs font-normal text-muted-foreground">
          <tr>{["VM label", "Customer", "Wallet status", "Amount", "Age"].map(name =>
            <th key={name} className="pb-2 pr-4 font-medium">{name}</th>)}</tr>
        </thead>
        <tbody>
          {report.data.map((hold, index) => (
            <tr className="border-t" key={index}>
              <td className="max-w-56 truncate py-3 pr-4 font-medium" title={hold.label}>{hold.label}</td>
              <td className="pr-4"><Link className="font-mono text-xs text-primary hover:underline" href={"/users/" + hold.owner_id}>{hold.owner_id}</Link></td>
              <td className="min-w-48 py-2 pr-4">
                {hold.state === "held" ? <span className="font-medium text-amber-500">Still held · overdue</span> :
                  <><span>Released · review VM</span>
                    <p className="text-xs text-muted-foreground">{new Date(hold.released_at!).toLocaleString()}</p></>}
              </td>
              <td className="pr-4 tabular-nums">{amount.format(hold.amount)}</td>
              <td className="whitespace-nowrap tabular-nums">{age(hold.age_minutes)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ScopedHolds({ owner, revision }: { owner: string; revision: number }) {
  const [page, setPage] = useState(1);
  const [refresh, setRefresh] = useState(0);
  const key = [page, refresh, revision].join(":");
  const [result, setResult] = useState<{ key: string; report: Report | null } | null>(null);
  const loading = result?.key !== key;
  const report = loading ? null : result?.report ?? null;
  const pager = report?.available ? report.pagination : null;

  useEffect(() => {
    let active = true;
    api.get<Report>("/admin/servers/holds", { params: { page, owner: owner || undefined } })
      .then(({ data }) => {
        if (!active) return;
        if (data?.available && page > Math.max(1, data.pagination.totalPages)) setPage(1);
        else setResult({ key, report: data ?? null });
      })
      .catch(() => { if (active) setResult({ key, report: null }); });
    return () => { active = false; };
  }, [owner, page, key]);

  return (
    <section aria-label="Provisioning holds" aria-busy={loading} className="mt-4 space-y-3 rounded-xl border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">Provisioning holds{pager && ` · ${pager.total}`}</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            {owner ? "Selected customer" : "All customers"} · Held over 75 minutes or released for review. Age is measured from creation.
            {report?.available && " Checked " + new Date(report.asOf).toLocaleTimeString() + "."}
          </p>
        </div>
        <Button size="sm" variant="outline" onClick={() => setRefresh(n => n + 1)} disabled={loading}>
          <RefreshCw className="size-3.5" />Refresh holds
        </Button>
      </div>
      {loading ? <p role="status" className="text-sm text-muted-foreground">Checking the hold journal…</p> : <HoldRows report={report} />}
      {pager && pager.totalPages > 1 && (
        <nav aria-label="Provisioning hold pages" className="flex items-center justify-end gap-2 text-xs">
          <span className="mr-2 text-muted-foreground">Page {pager.page} of {pager.totalPages}</span>
          <Button size="sm" variant="outline" aria-label="Previous holds" disabled={page <= 1} onClick={() => setPage(page - 1)}><ChevronLeft /></Button>
          <Button size="sm" variant="outline" aria-label="Next holds" disabled={page >= pager.totalPages} onClick={() => setPage(page + 1)}><ChevronRight /></Button>
        </nav>
      )}
    </section>
  );
}

export function ProvisionHolds({ revision }: { revision: number }) {
  const owner = useSearchParams().get("owner") || "";
  return <ScopedHolds key={owner} owner={owner} revision={revision} />;
}
