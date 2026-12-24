"use client";

import { useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { toast } from "sonner";
import { Switch } from "@/components/ui/switch";
import { emptyCounts, total, type Counts, type InstanceFilter, type PlanFilter, type Region, type RegionResponse } from "./catalog";
import { at, cell, control, Filter, Freshness, link, panel, ReadState, Refresh, request, row, small, StockCounts, thead, useRead } from "./common";

type Props = {
  onPlans: (filter: PlanFilter) => void;
  onInstances: (filter: InstanceFilter) => void;
};

export default function RegionsTab({ onPlans, onInstances }: Props) {
  const { data, error, reload } = useRead<RegionResponse>("regions");
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState("");
  const [pending, setPending] = useState("");
  const regions = data?.regions ?? [];
  const visible = regions.filter(r =>
    [r.id, r.label, r.country].some(t => t?.toLowerCase().includes(query.trim().toLowerCase())) &&
    (!kind || (kind === "enabled" && r.compute && r.is_active) ||
      (kind === "off" && !r.is_active) || (kind === "unsupported" && !r.compute) ||
      (kind === "missing" && r.stock.unknown > 0) || (kind === "stale" && r.stock.stale > 0) ||
      (kind === "empty" && r.stock.sold_out > 0 && r.stock.sold_out === total(r.stock))));
  async function toggle(region: Region) {
    if (pending) return;
    setPending(region.id);
    try {
      await request("regions", { method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: region.id, is_active: !region.is_active }) });
      toast.success(`${region.label} ${region.is_active ? "disabled" : "enabled"}`);
      reload();
    } catch { toast.error("Region change unconfirmed. Refresh before retrying."); }
    finally { setPending(""); }
  }

  function breakdown(region: Region, counts: Counts, filter: PlanFilter, label: string) {
    if (!region.compute || !total(counts)) return <span className={small}>—</span>;
    return <button type="button" className="min-w-14 rounded-md px-2 py-1 text-left tabular-nums hover:bg-muted"
      aria-label={`${region.label} · ${label} · ${counts.available} in stock of ${total(counts)}`}
      onClick={() => onPlans({ region: region.id, listedOnly: true, ...filter })}>
      <span className="font-semibold text-[#86b6ef]">{counts.available}</span>
      <span className={small}> / {total(counts)}</span>
      {counts.unknown + counts.stale > 0 && <span className="block text-xs text-amber-300">{counts.unknown + counts.stale} unverified</span>}
    </button>;
  }

  const generations = [...new Set(["G6", "G7", "G8", ...regions.flatMap(r => Object.keys(r.by_generation))])]
    .sort((a,b) => a.localeCompare(b,"en",{numeric:true}));
  return <div className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div><h2 className="font-heading text-base font-semibold">Regional capacity</h2>
        <p className={small}>Counts cover listed CPU types with sales enabled. The region switch controls new deployments independently.</p>
      </div>
      <Refresh onClick={reload} disabled={!!pending} />
    </div>
    <div className="flex flex-wrap items-end gap-3">
      <Filter label="Region or country"><input type="search" className={control} value={query} onChange={e => setQuery(e.target.value)} placeholder="City, code or country"/></Filter>
      <Filter label="Show"><select className={control} value={kind} onChange={e => setKind(e.target.value)}>
        <option value="">All regions</option><option value="enabled">Enabled compute</option><option value="off">Disabled</option>
        <option value="missing">Unknown stock</option><option value="stale">Stale reports</option>
        <option value="empty">All types sold out</option><option value="unsupported">No compute support</option>
      </select></Filter>
      {data && <p className="mb-2 text-sm text-muted-foreground">{visible.length} of {regions.length} regions</p>}
    </div>
    {!data ? <ReadState name="regions" error={error} retry={reload} /> : <>
      <p className={small}>Each cell shows in-stock types / listed types. High memory spans generations. Select a count to inspect the matching types.</p>
      <div className={panel}>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[960px] text-left text-sm">
            <thead className={thead}><tr><th>Region</th><th>Stock and latest check</th>
              {generations.map(g => <th key={g}>{g}</th>)}<th>High memory</th><th>Enabled</th></tr></thead>
            <tbody>{visible.map(r => <tr className={row} key={r.id}>
              <td className={cell}>
                <div className="font-medium">{r.label}</div>
                <div className={small}>{r.id} · {r.country?.toUpperCase()} · {r.status || "Unknown"}</div>
                <details className={small + " mt-1 max-w-64"}>
                  <summary className="cursor-pointer">{r.capabilities.length} capabilities</summary>
                  <p className="py-1">{r.capabilities.join(", ") || "None reported"}</p>
                  <p>Region sync · <Freshness value={r.synced_at}/></p>
                </details>
                <button type="button" className={link + " mt-1 text-xs"} onClick={() => onInstances({region:r.id})}>Instances <ArrowUpRight size={12}/></button>
              </td>
              <td className={cell + " max-w-60"}>
                {r.compute ? <>
                  <button type="button" className="text-left hover:underline" onClick={() => onPlans({region:r.id, listedOnly:true})}><StockCounts counts={r.stock}/></button>
                  <p className={small + " mt-1"}>{at(r.last_check)}</p>
                </> : <span className={small}>Compute unavailable</span>}
              </td>
              {generations.map(g => <td className="px-2 py-3" key={g}>{breakdown(r, r.by_generation[g] ?? emptyCounts(), { generation:g }, g)}</td>)}
              <td className="px-2 py-3">{breakdown(r, r.high_memory, {family:"High memory"}, "High memory")}</td>
              <td className={cell}>
                <Switch aria-label={`Enable ${r.label}`} disabled={!!pending} checked={r.is_active} onCheckedChange={() => void toggle(r)} />
              </td>
            </tr>)}</tbody>
          </table>
        </div>
        {!visible.length && <p className="p-6 text-sm text-muted-foreground">{regions.length ? "No matching regions." : "No regions synced."}</p>}
      </div>
    </>}
  </div>;
}
