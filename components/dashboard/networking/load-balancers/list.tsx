"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { Inventory, Summary } from "@/lib/services/networking/load-balancers/schema";
import { api, Badge, font, heading, input, muted, panel, path, primary, ReadState, Reload, useResource } from "./common";
import { ChangeDialog } from "./change-dialog";

export function BalancerList() {
  const { data, reload, error } = useResource<Inventory>(api);
  const [search, setSearch] = useState("");
  const [state, setState] = useState("");
  const [region, setRegion] = useState("");
  const [open, setOpen] = useState(false);
  const router = useRouter();
  const items = data?.items ?? [];
  const allowances = data?.allowances ?? [];
  const remaining = allowances.reduce((n,a) => n + a.available, 0);
  const regions = [...new Set([...items, ...allowances].map(i => i.region))].sort();
  const filtered = items.filter(item => (!state || state === item.state) && (!region || region === item.region) &&
    item.label.toLowerCase().includes(search.trim().toLowerCase()));
  const pending = items.filter(item => item.state !== "active").length;

  return <section className="vm-page @container space-y-6">
    <header className="flex flex-wrap items-start justify-between gap-4">
      <div>
        <h1 style={font} className={heading}>Load balancers</h1>
        <p className={muted + " mt-2"}>Distribute incoming connections across private backends in one region.</p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Reload click={reload}/>
        <button className={primary} disabled={!remaining} onClick={() => setOpen(true)}>Create load balancer</button>
      </div>
    </header>

    {!data ? <ReadState error={error} reload={reload}/> : <>
      <dl className="vm-metrics" aria-label="Load balancer totals">
        <div><dt>Load balancers</dt><dd className="vm-figure">{items.length}</dd><dd className={muted}>{pending} pending or under review</dd></div>
        <div><dt>Listeners</dt><dd className="vm-figure">{items.reduce((sum,b) => sum + b.listener_count,0)}</dd><dd className={muted}>Saved configurations</dd></div>
        <div><dt>Backends</dt><dd className="vm-figure">{items.reduce((sum,b) => sum + b.backend_count,0)}</dd><dd className={muted}>Saved assignments</dd></div>
        <div><dt>Available slots</dt><dd className="vm-figure">{remaining}</dd><dd className={muted}>Across funded regions</dd></div>
      </dl>
      <div className="flex flex-wrap items-center gap-2 text-[13px] text-zinc-300">
        {allowances.length ? allowances.map(a => <span className="rounded-[4px] border border-white/10 px-3 py-1.5 tabular-nums" key={a.region}>
          {a.region} · {a.used} of {a.max_balancers} slots used
        </span>) : <span>Creation requires a platform-funded allowance in your region. Contact support to request one.</span>}
        {!!allowances.length && !remaining && <span className="text-amber-200">No funded slots left. Pending requests still count.</span>}
      </div>
      <div className="space-y-3">
        <div className={panel + " grid grid-cols-2 items-center gap-2 p-2 sm:grid-cols-[minmax(10rem,1fr)_auto_auto_auto]"}>
          <input className={input + " col-span-2 sm:col-span-1"} type="search" aria-label="Search load balancers" placeholder="Search by name" value={search} onChange={e => setSearch(e.target.value)} />
          <select className={input} aria-label="Filter region" value={region} onChange={e => setRegion(e.target.value)}>
            <option value="">All regions</option>{regions.map(r => <option key={r}>{r}</option>)}
          </select>
          <select className={input} aria-label="Filter state" value={state} onChange={e => setState(e.target.value)}>
            <option value="">All states</option><option value="active">Active</option><option value="pending">Pending</option><option value="review">Needs review</option>
          </select>
          <span className={muted + " px-2 tabular-nums"}>{filtered.length} of {items.length}</span>
        </div>
        <div className={panel + " divide-y divide-white/[.08]"}>
          <div className="vm-caption hidden grid-cols-[minmax(0,2fr)_1fr_1fr_1fr_1fr] gap-3 px-5 py-3 md:grid">
            <span>Name</span><span>Region</span><span>State</span><span>Listeners</span><span>Backends</span>
          </div>
          {filtered.map(item => <Link key={item.id} href={path + "/" + item.id}
            className="grid grid-cols-2 items-center gap-x-3 gap-y-1.5 px-4 py-4 text-[13px] hover:bg-white/5 md:grid-cols-[minmax(0,2fr)_1fr_1fr_1fr_1fr] md:px-5">
            <span className="break-all text-sm font-medium text-sky-300">{item.label}</span>
            <span className="font-mono text-xs text-zinc-400">{item.region}</span>
            <Badge state={item.state}/><span>{item.listener_count}<span className="md:hidden"> listeners</span></span>
            <span>{item.backend_count}<span className="md:hidden"> backends</span></span>
          </Link>)}
          {!filtered.length && <div className="px-6 py-12 text-center">
            <h2 style={font} className="text-lg font-semibold">{items.length ? "No matches" : "No load balancers yet"}</h2>
            <p className={muted + " mt-1"}>{items.length ? "Change the filters to see more results." : "Start with a funded region, then add a listener and a VM with a managed private IPv4 address."}</p>
          </div>}
        </div>
      </div>
      {open && <ChangeDialog selection={{action:"create"}} allowances={allowances} close={() => setOpen(false)}
        done={(result?: Summary) => {
          setOpen(false);
          if (result) router.push(path + "/" + result.id);
          else reload();
        }}/>}
    </>}
  </section>;
}
