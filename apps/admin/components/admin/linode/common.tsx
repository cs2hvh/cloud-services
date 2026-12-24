"use client";

import { useEffect, useState, type ReactNode } from "react";
import { AlertCircle, RefreshCw } from "lucide-react";
import { isStale, stockKeys, STOCK_LABELS, total, type Counts, type Stock } from "./catalog";

export const panel = "overflow-hidden rounded-xl border border-border bg-card";
export const control = "h-9 min-w-0 rounded-md border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-50";
export const small = "text-xs leading-5 text-muted-foreground";
export const link = "inline-flex items-center gap-1.5 text-sm font-medium text-[#86b6ef] hover:underline";
export const row = "border-b border-border/70 last:border-0 hover:bg-muted/20";
export const cell = "px-4 py-3 align-middle";
export const thead = "border-b border-border bg-muted/30 text-left text-xs font-medium text-muted-foreground [&_th]:whitespace-nowrap [&_th]:px-4 [&_th]:py-3";
export const rate = (n: number | null) => n == null ? "Unknown" : "$" + n.toFixed(5);
export const monthly = (n: number | null) => n == null ? "Unknown" : "$" + n.toFixed(2);
export const at = (value: string | null) =>
  value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString().slice(0,16).replace("T", " ") + " UTC" : "No timestamp";

export function Freshness({ value }: { value: string | null }) {
  return <span className={isStale(value) ? "text-amber-300" : ""}>
    {value && isStale(value) && "Stale · "}{at(value)}
  </span>;
}

const tones: Record<Stock, string> = {
  available: "text-emerald-300", sold_out: "text-rose-300", unknown: "text-muted-foreground", stale: "text-amber-300",
};
export function StockCounts({ counts }: { counts: Counts }) {
  const size = total(counts);
  if (!size) return <span className={small}>No combinations</span>;
  return <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums">
    {stockKeys.filter(key => counts[key] > 0).map(key =>
      <span key={key} className={tones[key]}>{size > 1 ? counts[key] + " " : ""}{STOCK_LABELS[key]}</span>)}
  </span>;
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch("/api/admin/linode/" + path, { cache: "no-store", ...init });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload?.ok) {
    throw new Error(response.status === 403 ? "Administrator access is required." :
      response.status === 400 && typeof payload?.error === "string" ? payload.error :
        "Unable to verify this request. Refresh and try again.");
  }
  return payload;
}

// Hide the prior result when changing a filter or refreshing. A response
// arriving out of order must never be presented under another region.
export function useRead<T>(path: string) {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ key: string; data?: T; error?: string }>();
  const key = path + ":" + revision;
  useEffect(() => {
    const ctrl = new AbortController();
    request<T>(path, { signal: ctrl.signal }).then(
      data => { if (!ctrl.signal.aborted) setResult({ key, data }); },
      error => { if (!ctrl.signal.aborted) setResult({ key, error: error instanceof Error ? error.message : "Unable to load data." }); },
    );
    return () => ctrl.abort();
  }, [path, key]);
  return { ...(result?.key === key ? result : {}), reload: () => setRevision(r => r + 1) };
}

export function Refresh({ onClick, disabled = false }: { onClick: () => void; disabled?: boolean }) {
  return <button type="button" className={control + " inline-flex items-center gap-2 hover:bg-muted"} onClick={onClick} disabled={disabled}>
    <RefreshCw size={14} />Refresh
  </button>;
}
export function ReadState({ error, retry, name }: { error?: string; retry: () => void; name: string }) {
  return <div className={panel + " flex flex-wrap items-center gap-3 p-6 text-sm"} role={error ? "alert" : "status"}>
    {error ? <><AlertCircle className="text-amber-300" size={17} />{error}<button type="button" className={link} onClick={retry}>Retry</button></>
      : <><RefreshCw className="animate-spin" size={16} />Loading {name}…</>}
  </div>;
}
export function Filter({ label, children }: { label: string; children: ReactNode }) {
  return <label className="flex min-w-0 flex-col gap-1.5"><span className="text-xs font-medium text-muted-foreground">{label}</span>{children}</label>;
}
