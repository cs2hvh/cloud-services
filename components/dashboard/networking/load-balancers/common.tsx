"use client";

import { useEffect, useState, type ReactNode } from "react";
import { RefreshCw } from "lucide-react";

export const path = "/dashboard/services/load-balancers";
export const api = "/api/services/networking/load-balancers";
export const panel = "min-w-0 rounded-[4px] border border-white/10 bg-[#111216]";
export const muted = "text-[13px] leading-5 text-zinc-400";
export const primary = "vm-command vm-command-primary";
export const secondary = "vm-command";
export const danger = "vm-command !border-red-400/30 !text-red-300 hover:!bg-red-400/10";
export const textAction = "text-[13px] font-medium text-sky-300 hover:text-sky-100 disabled:opacity-40";
export const input = "h-10 min-w-0 w-full rounded-[4px] border border-white/15 bg-[#08090b] px-3 text-sm text-zinc-100 [color-scheme:dark] focus-visible:outline-2 focus-visible:outline-sky-400 disabled:text-zinc-400";
export const heading = "text-[30px] sm:text-[36px] leading-[1.05] font-semibold tracking-tight text-zinc-50";
export const font = { fontFamily: "var(--font-nunito), system-ui, sans-serif" };

export function Field({ children, label }: { children: ReactNode; label: string }) {
  return <label className="flex min-w-0 flex-col gap-1.5 text-[13px] font-medium text-zinc-300">{label}{children}</label>;
}
export function Badge({ state }: { state: string }) {
  return <span className={`inline-flex items-center gap-1.5 whitespace-nowrap text-[13px] font-medium ${
    state === "UP" || state === "active" ? "text-emerald-300" : state === "DOWN" || state === "review" ?
      "text-amber-200" : "text-zinc-400"}`}>
    <span className="size-1.5 rounded-full bg-current" aria-hidden />
    {state === "review" ? "Needs review" : state.charAt(0).toUpperCase() + state.slice(1).toLowerCase()}
  </span>;
}
export function Reload({ click }: { click: () => void }) {
  return <button type="button" className={secondary} onClick={click}><RefreshCw size={14}/> Refresh</button>;
}

export async function send<T>(url: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(url, { cache: "no-store", ...init });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.ok || !body.data) throw new Error(typeof body?.error === "string" ? body.error : "Unable to verify the response. Refresh before retrying.");
  return body.data;
}

export function useResource<T>(url: string) {
  const [revision, setRevision] = useState(0);
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const ctrl = new AbortController();
    setError("");
    setData(null);
    send<T>(url, {signal: ctrl.signal}).then(
      value => { if (!ctrl.signal.aborted) setData(value); },
      err => { if (!ctrl.signal.aborted) setError(err instanceof Error ? err.message : "Data unavailable."); },
    );
    return () => ctrl.abort();
  }, [url, revision]);
  return { data, error, reload: () => setRevision(n => n + 1) };
}

export function ReadState({ error, reload }: { error: string; reload: () => void }) {
  return <div className={panel + " flex flex-wrap items-center justify-between gap-3 p-6 text-sm text-zinc-300"} role={error ? "alert" : "status"}>
    {error || "Loading…"}
    {error && <button type="button" className={secondary} onClick={reload}>Retry</button>}
  </div>;
}
