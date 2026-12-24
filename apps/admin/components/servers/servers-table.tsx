"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ChevronLeft, ChevronRight, RefreshCw, Search, X } from "lucide-react";
import api from "@/lib/axios/axios";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { StatusBadge } from "./status-badge";
import { Indicators, Owner, price, ServerDetail } from "./server-detail";
import type { Pagination, ServerRow } from "./types";

type Inventory = {
  data: ServerRow[];
  pagination: Pagination;
  regions: { id: string; label: string; provider: string }[];
};
const field = "h-9 min-w-0 max-w-full rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-2 focus-visible:outline-ring";
const states = ["running", "stopped", "active", "provisioning", "suspended", "failed", "error", "destroyed"];

function update(values: Record<string, string>, open = false) {
  const url = new URL(window.location.href);
  for (const [key, value] of Object.entries(values)) {
    if (value) url.searchParams.set(key, value);
    else url.searchParams.delete(key);
  }
  const next = url.pathname + url.search;
  if (open) window.history.pushState(null, "", next);
  else window.history.replaceState(null, "", next);
}

export function ServersTable({ onChanged, revision = 0 }: { onChanged: () => void; revision?: number }) {
  const query = useSearchParams();
  const owner = query.get("owner")?.toLowerCase() || "";
  const search = query.get("search") || "";
  const status = query.get("status") || "";
  const provider = query.get("provider") || "";
  const region = query.get("region") || "";
  const id = Number(query.get("vm"));
  const page = Math.max(1, Number.parseInt(query.get("page") || "", 10) || 1);
  const [text, setText] = useState(search);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [retry, setRetry] = useState(0);
  const key = JSON.stringify([page, owner, search, status, provider, region, retry, revision]);
  const [result, setResult] = useState<{ key: string; payload: Inventory | null } | null>(null);

  useEffect(() => {
    setText(search);
    return () => { if (timer.current) clearTimeout(timer.current); };
  }, [search]);

  useEffect(() => {
    let active = true;
    api.get<Inventory>("/admin/servers", { params: {
      page, limit: 25, search: search || undefined, owner: owner || undefined,
      provider: provider || undefined, status: status || undefined, region: region || undefined,
    } }).then(res => {
      const payload = res.data;
      if (!active) return;
      if (payload?.pagination && page > Math.max(1, payload.pagination.totalPages)) {
        update({ page: "1" });
        return;
      }
      setResult({ key, payload: payload?.pagination && Array.isArray(payload.data) ? payload : null });
    }).catch(() => { if (active) setResult({ key, payload: null }); });
    return () => { active = false; };
  }, [key, owner, page, provider, region, search, status]);

  const loading = key !== result?.key;
  const inventory = loading ? null : result?.payload;
  const pager = inventory?.pagination;
  const regions = (result?.payload?.regions ?? []).filter(r => !provider || provider === r.provider);
  const count = pager?.total;
  const filtered = !!(provider || region || text || owner || status || search);

  function reset() {
    if (timer.current) clearTimeout(timer.current);
    setText("");
    update({ page: "", owner: "", search: "", status: "", provider: "", region: "" });
  }
  function submit(value: string) {
    if (timer.current) clearTimeout(timer.current);
    update({ search: value.trim(), page: "" });
  }

  return (
    <section id="inventory" aria-label="Server inventory" className="mt-4 overflow-hidden rounded-xl border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-4">
        <h2 className="text-sm font-semibold">Server inventory
          <span className="ml-2 text-xs font-normal tabular-nums text-muted-foreground" aria-live="polite">
            {loading ? "Loading…" : count != null ? `${count} results` : ""}
          </span>
        </h2>
        <div className="flex gap-2">
          {filtered && <Button variant="ghost" size="sm" onClick={reset}><X className="size-3.5" />Clear filters</Button>}
          <Button variant="outline" size="sm" disabled={loading} onClick={() => setRetry(n => n + 1)}>
            <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />Refresh
          </Button>
        </div>
      </div>
      {owner && <div className="mx-4 mt-3 flex flex-wrap items-center gap-2 rounded-lg border bg-muted/30 px-3 py-2 text-xs">
        <span className="text-muted-foreground">Customer</span>
        <Link className="break-all text-primary hover:underline" href={"/users/" + encodeURIComponent(owner)}>{owner}</Link>
        <button type="button" aria-label="Remove owner filter" onClick={() => update({ owner: "", page: "" })}><X className="size-4" /></button>
      </div>}
      <div className="grid grid-cols-2 gap-2 border-b p-4 lg:grid-cols-[minmax(180px,1fr)_9rem_9rem_11rem]">
        <form className="relative col-span-2 lg:col-span-1" role="search" onSubmit={event => { event.preventDefault(); submit(text); }}>
          <Search className="absolute left-3 top-2.5 size-4 text-muted-foreground" />
          <Input type="search" value={text} placeholder="Name, owner, VM ID, IP or plan" aria-label="Search servers" maxLength={150}
            className="h-9 pl-9" onChange={e => {
              const value = e.target.value;
              setText(value);
              if (timer.current) clearTimeout(timer.current);
              timer.current = setTimeout(() => submit(value), 340);
            }} />
        </form>
        <select className={field} aria-label="Provider" value={provider} onChange={e => update({ provider: e.target.value, page: "", region: "" })}>
          <option value="">All providers</option><option value="linode">Linode</option><option value="proxmox">Proxmox</option>
        </select>
        <select className={field} aria-label="Server state" value={status} onChange={e => update({ status: e.target.value, page: "" })}>
          <option value="">All states</option>
          {states.map(s => <option key={s} value={s}>{s[0].toUpperCase() + s.slice(1)}</option>)}
        </select>
        <select className={field + " col-span-2 lg:col-span-1"} aria-label="Region" value={region}
          onChange={e => update({ region: e.target.value, page: "" })}>
          <option value="">All regions</option>
          {region && !regions.some(entry => entry.id === region) && <option value={region}>{region}</option>}
          {regions.map(r => <option key={r.provider + r.id} value={r.id}>{r.label} · {r.id}</option>)}
        </select>
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="pl-4">Server / IP</TableHead>
            <TableHead>Customer</TableHead>
            <TableHead>Provider / region</TableHead>
            <TableHead>Plan / resources</TableHead>
            <TableHead>State / checks</TableHead>
            <TableHead className="text-right">USD / hr</TableHead>
            <TableHead className="text-right pr-4">Actions</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {!inventory?.data.length && <TableRow><TableCell colSpan={7} className="py-10 text-center text-sm text-muted-foreground">
            {loading ? "Checking server inventory…" : !inventory ?
              <span role="alert">Server inventory unavailable. Refresh or clear the filters.</span>
              : filtered ? "No machines match these filters." : "No server records found."}
          </TableCell></TableRow>}
          {inventory?.data.map(row => (
            <TableRow key={row.id}>
              <TableCell className="pl-4">
                <button type="button" className="max-w-48 truncate font-medium text-primary hover:underline"
                  onClick={() => update({ vm: String(row.id) }, true)}>{row.name || "Unnamed server"}</button>
                <p className="font-mono text-xs text-muted-foreground">#{row.id} · {row.ip || "No IP"}</p>
              </TableCell>
              <TableCell className="max-w-44 truncate"><Owner server={row} /></TableCell>
              <TableCell>
                <span className="capitalize">{row.provider || "Unknown"} {row.linode_id ?? row.vmid}</span>
                <p className="text-xs text-muted-foreground">{row.region_label || "Unreported"}</p>
              </TableCell>
              <TableCell>
                <span className="font-mono text-xs">{row.plan_slug || "Unassigned"}</span>
                <p className="text-xs text-muted-foreground">{row.cpu_cores ?? "—"} CPU · {row.memory_mb ?? "—"} MB · {row.disk_gb ?? "—"} GB</p>
              </TableCell>
              <TableCell><div className="space-y-1"><StatusBadge status={row.status} /><Indicators server={row}/></div></TableCell>
              <TableCell className="text-right tabular-nums">{price(row.hourly_cost)}</TableCell>
              <TableCell className="pr-4 text-right"><Button variant="outline" size="sm" onClick={() => update({ vm: String(row.id) }, true)}>
                Manage
              </Button></TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {pager && pager.totalPages > 1 && <nav aria-label="Inventory pages" className="flex items-center justify-between border-t px-4 py-3">
        <span className="text-xs text-muted-foreground">Page {page} of {pager.totalPages}</span>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" disabled={page <= 1} aria-label="Previous page" onClick={() => update({ page: String(page - 1) })}><ChevronLeft className="size-4"/></Button>
          <Button variant="outline" size="sm" disabled={page >= pager.totalPages} aria-label="Next page" onClick={() => update({ page: String(page + 1) })}><ChevronRight className="size-4"/></Button>
        </div>
      </nav>}
      {Number.isSafeInteger(id) && id > 0 && <ServerDetail key={id} id={id} owner={owner} close={() => update({ vm: "" })} changed={onChanged} />}
    </section>
  );
}
