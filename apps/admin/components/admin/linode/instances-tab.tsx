"use client";

import { useState } from "react";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { generation, isStale, type Instance, type InstanceFilter, type PlanFilter } from "./catalog";
import { cell, control, Filter, Freshness, link, panel, rate, ReadState, Refresh, row, small, thead, useRead } from "./common";

type Inventory = { instances: Instance[]; total: number; page: number; page_size: number };
type Props = { initial: InstanceFilter; onPlans: (filter: PlanFilter) => void };

export default function InstancesTab({ initial, onPlans }: Props) {
  const [scope, setScope] = useState(initial);
  const [page, setPage] = useState(1);
  const [term, setTerm] = useState("");
  const [search, setSearch] = useState("");
  const params = new URLSearchParams({ page: String(page) });
  if (search) params.set("search", search);
  if (scope.region) params.set("region", scope.region);
  if (scope.type) params.set("type", scope.type);
  const { data, error, reload } = useRead<Inventory>("instances?" + params);
  function reset() {
    setPage(1);
    setSearch("");
    setTerm("");
    setScope({});
  }

  return <div className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h2 className="font-heading text-base font-semibold">Instance ledger</h2>
        <p className={small}>Tracked VMs without a billing end date. Open a server for operations or an owner for their account.</p>
      </div>
      <Refresh onClick={reload}/>
    </div>
    <form className="flex flex-wrap items-end gap-3" onSubmit={e => { e.preventDefault(); setSearch(term.trim()); setPage(1); }}>
      <Filter label="Find an instance"><input type="search" className={control + " w-full sm:w-80"} maxLength={128}
        value={term} onChange={e => setTerm(e.target.value)} placeholder="Server, owner email or numeric ID"/></Filter>
      <Button type="submit" variant="outline">Search</Button>
      <button className={link + " mb-2"} type="button" onClick={reset}>Clear filters</button>
      {scope.region && <span className="mb-1 rounded bg-muted px-2 py-1 text-xs">{scope.region}</span>}
      {scope.type && <span className="mb-1 rounded bg-muted px-2 py-1 font-mono text-xs">{scope.type}</span>}
    </form>
    <p className={small}>Estimated gross margin is the frozen hourly rate less regional list cost, divided by the frozen rate. Costs include enabled backups. No estimate is shown for incomplete or stale pricing.</p>
    {!data ? <ReadState name="inventory" error={error} retry={reload} /> :
      <div className={panel}>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[900px] text-left text-sm">
            <thead className={thead}><tr><th>Server</th><th>Owner</th><th>Type and location</th><th>State</th><th>Quoted / h</th><th>List / h</th><th>Margin</th></tr></thead>
            <tbody>{data.instances.map(vm => {
              const owner = vm.owner_email || vm.owner_id || "Unassigned";
              const stale = isStale(vm.synced_at);
              return <tr className={row} key={vm.id}>
                <td className={cell}>
                  <Link className={link + " break-all"} prefetch={false} href={`/servers?vm=${vm.id}`}>
                    {vm.name || `Server #${vm.id}`}<ArrowUpRight size={12} className="shrink-0"/>
                  </Link>
                  <p className={small}>#{vm.id} · Linode {vm.linode_id ?? "unassigned"}</p>
                </td>
                <td className={cell + " max-w-56 break-all"}>
                  {vm.owner_id ? <Link className={link} prefetch={false} href={`/users/${encodeURIComponent(vm.owner_id)}`}>{owner}</Link> : owner}
                </td>
                <td className={cell}>
                  {vm.type_id ? <button type="button" className={link + " font-mono text-xs"}
                    onClick={() => onPlans({ region: vm.location ?? undefined, generation: generation(vm.type_id!), search: vm.type_id! })}>
                    {vm.type_id}
                  </button> : "Unknown type"}
                  <p className={small}>{vm.location ?? "Unknown region"} · Backups {vm.backups_enabled === null ? "unknown" : vm.backups_enabled ? "on" : "off"}</p>
                </td>
                <td className={cell + " capitalize"}>{vm.status ?? "Unknown"}</td>
                <td className={cell + " tabular-nums"}>{rate(vm.hourly_cost)}</td>
                <td className={cell + " tabular-nums"}>{rate(vm.linode_hourly_usd)}
                  <div className={small}><Freshness value={vm.synced_at} /></div>
                </td>
                <td className={cell + " tabular-nums " + (!stale && vm.margin_pct != null && vm.margin_pct < 0 ? "text-rose-300" : "")}>
                  {stale || vm.margin_pct == null ? "—" : vm.margin_pct.toFixed(1) + "%"}
                </td>
              </tr>;
            })}</tbody>
          </table>
        </div>
        {!data.instances.length && <p className="p-6 text-sm text-muted-foreground">No matching instances on this page.</p>}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-3">
          <span className={small}>{data.instances.length ? `${(page-1)*data.page_size+1}–${(page-1)*data.page_size+data.instances.length} of ` : ""}{data.total} instances</span>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage(n => n-1)}>Previous</Button>
            <Button size="sm" variant="outline" disabled={page*data.page_size >= data.total} onClick={() => setPage(n => n+1)}>Next</Button>
          </div>
        </div>
      </div>}
  </div>;
}
