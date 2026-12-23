"use client";

import { Fragment, useState } from "react";
import { ArrowUpRight, ChevronDown, Save } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  HOURS, MAX_AGE_HOURS, isStale, resale, stockKeys, STOCK_LABELS, type InstanceFilter, type Plan,
  type PlanFilter, type PlansResponse, type Rates, type RegionChoice, type Stock, type StockFilter,
} from "./catalog";
import {
  at, cell, control, Filter, Freshness, link, monthly, panel, rate, ReadState, Refresh, request,
  row, small, StockCounts, thead, useRead,
} from "./common";

type Props = { initial: PlanFilter; onInstances: (filter: InstanceFilter) => void };
const priceInput = control + " w-full tabular-nums";
const sizes = (mb: number) => (mb / 1024).toLocaleString("en-US", { maximumFractionDigits: 2 }) + " GB";

type CoverageRow = Rates & Omit<RegionChoice, "compute"> & { stock: Stock; checked_at: string | null };

function RegionalBreakdown({ typeId, markup, floor, valid, onInstances }: {
  typeId: string; markup: number; floor: number; valid: boolean; onInstances: Props["onInstances"];
}) {
  const [state, setState] = useState<StockFilter>("all");
  const { data, error, reload } = useRead<{ coverage: CoverageRow[] }>("plans?type_id=" + encodeURIComponent(typeId));
  if (!data) return <ReadState error={error} retry={reload} name="regional comparison" />;
  const rows = data.coverage.filter(r => state === "all" || r.stock === state);
  return <div className="space-y-2">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <label className="flex items-center gap-2">Regional reports
        <select value={state} className={control} onChange={e => setState(e.target.value as StockFilter)}>
          <option value="all">All regions</option>
          {stockKeys.map(key => <option key={key} value={key}>{STOCK_LABELS[key]}</option>)}
        </select>
      </label>
      <span className={small}>{rows.length} of {data.coverage.length} regions · hourly USD using the values above</span>
    </div>
    <div className="max-h-80 overflow-auto rounded-lg border border-border">
      <table className="w-full text-left text-xs tabular-nums">
        <thead className={thead + " sticky top-0 bg-card"}><tr>
          <th>Region</th><th>Provider stock</th><th>List</th><th>Backup list</th><th>Resale</th><th>With backups</th><th>Fleet</th>
        </tr></thead>
        <tbody>{rows.map(r => {
          const quote = valid ? resale(r, markup, floor) : null;
          return <tr key={r.id} className={row}>
            <td className={cell}>{r.label} · {r.id}
              {!r.is_active && <span className="ml-2 text-amber-300">Disabled</span>}
              {r.status !== "ok" && <span className="ml-2 text-amber-300">{r.status || "No status"}</span>}
            </td>
            <td className={cell}>{STOCK_LABELS[r.stock]}<div className={small}>{at(r.checked_at)}</div></td>
            <td className={cell}>{rate(r.hourly_usd)}{r.regional_compute && <div className="text-sky-300">Override</div>}</td>
            <td className={cell}>{rate(r.backups_hourly_usd)}{r.regional_backup && <div className="text-sky-300">Override</div>}</td>
            <td className={cell}>{quote ? rate(quote.hourly) : "—"}</td>
            <td className={cell}>{quote?.combined == null ? "Unavailable" : rate(quote.combined)}</td>
            <td className={cell}><button type="button" className={link + " text-xs"} onClick={() => onInstances({ type:typeId, region:r.id })}>Instances</button></td>
          </tr>;
        })}</tbody>
      </table>
      {!rows.length && <p className="p-4 text-sm text-muted-foreground">No matching regions.</p>}
    </div>
  </div>;
}

function PricingEditor({ plan, region, saved, onInstances }: {
  plan: Plan; region: string; saved: () => void; onInstances: Props["onInstances"];
}) {
  // Draft values stay strings so clearing a field cannot reset its rate to zero.
  const [factor, setFactor] = useState(String(plan.markup_pct));
  const [minimum, setMinimum] = useState(String(plan.floor_per_hour_usd));
  const [busy, setBusy] = useState(false);
  const [compare, setCompare] = useState(false);
  const [error, setError] = useState("");
  const markup = Number(factor);
  const floor = Number(minimum);
  const valid = !!factor.trim() && !!minimum.trim() && Number.isFinite(markup) && markup >= 1 &&
    Number.isFinite(floor) && floor >= 0;
  const changed = !valid || markup !== plan.markup_pct || floor !== plan.floor_per_hour_usd;
  const dirty = changed || !plan.has_pricing;
  const preview = valid ? resale(plan, markup, floor) : null;
  const name = region || "Base";

  async function patch(values: Record<string, number | boolean>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await request("plans", {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type_id: plan.id, ...values }),
      });
      toast.success(`Saved ${plan.id}`);
      saved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Unable to save the plan.");
    } finally { setBusy(false); }
  }

  return <div className="space-y-4 border-l-2 border-[#3987e5] bg-muted/20 p-4 sm:p-5">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h3 className="font-heading text-sm font-semibold">Pricing and visibility · {plan.id}</h3>
        <p className={small}>Edits apply to this type across all regions. Existing VM rates stay unchanged until re-priced.</p>
      </div>
      <button type="button" className={link} onClick={() => onInstances({ type: plan.id, region })}>
        Inspect instances <ArrowUpRight size={14} />
      </button>
    </div>
    <div className="grid gap-5 lg:grid-cols-2">
      <form className="space-y-3" onSubmit={e => {
        e.preventDefault();
        if (valid && dirty && !busy) void patch({ markup_pct: markup, floor_per_hour_usd: floor });
      }}>
        <div className="grid gap-3 sm:grid-cols-2">
          <Filter label="Markup multiplier"><input type="number" required min="1" step="any" className={priceInput}
            value={factor} disabled={busy} onChange={e => setFactor(e.target.value)} /></Filter>
          <Filter label="Hourly floor (USD)"><input type="number" required min="0" step="any" className={priceInput}
            value={minimum} disabled={busy} onChange={e => setMinimum(e.target.value)} /></Filter>
        </div>
        <p className={small}>1.25 adds 25% to list rates. Only compute has a price floor. Estimates use {HOURS} hours.</p>
        <p className={small}>Backup projections use the regional override if recorded, otherwise the base rate. Verify the customer quote before changing prices.</p>
        {!valid && <p role="alert" className="text-xs text-amber-300">Enter a multiplier of at least 1 and a nonnegative floor.</p>}
        {!plan.has_pricing && <p className="text-xs text-amber-300">No pricing row. The defaults shown are used until a rule is saved.</p>}
        <Button size="sm" type="submit" disabled={busy || !valid || !dirty}><Save size={14} />{busy ? "Saving…" : "Save rates"}</Button>
      </form>
      <div className="rounded-lg border border-border bg-card p-4 text-sm tabular-nums">
        <h4 className="mb-3 font-medium">{name} · {dirty ? "Draft estimate" : "Rate breakdown"}</h4>
        <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-2 text-right [&_dt]:text-left [&_dt]:text-muted-foreground">
          <dt>Compute list{plan.regional_compute && " · regional"}</dt><dd>{rate(plan.hourly_usd)}/h</dd>
          <dt>Backup list{plan.regional_backup && " · regional"}</dt><dd>{rate(plan.backups_hourly_usd)}/h</dd>
          <dt>Compute resale</dt><dd>{preview ? rate(preview.hourly) : "—"}/h</dd>
          <dt>Backup resale</dt><dd>{preview ? rate(preview.backup) : "—"}/h</dd>
          <dt>With backups</dt><dd>{preview?.combined != null ? rate(preview.combined) + "/h" : "Unavailable"}</dd>
          <dt>Compute estimate</dt><dd>{preview ? monthly(preview.monthly) : "—"}/mo</dd>
        </dl>
      </div>
    </div>
    <div className="flex flex-wrap items-center gap-x-6 gap-y-3 text-sm">
      <label className="flex items-center gap-2"><Switch checked={plan.type_is_active}
        disabled={busy || changed} onCheckedChange={v => void patch({ type_is_active: v })} />Type listed</label>
      <label className="flex items-center gap-2"><Switch checked={plan.pricing_is_active}
        disabled={busy || changed} onCheckedChange={v => void patch({ is_active: v })} />Selling enabled</label>
      <span className={small}>Type sync · <Freshness value={plan.synced_at} /></span>
    </div>
    <button className={link} type="button" aria-expanded={compare} onClick={() => setCompare(v => !v)}>
      <ChevronDown size={15} className={compare ? "" : "-rotate-90"} />
      {compare ? "Hide regional comparison" : "Compare stock and prices by region"}
    </button>
    {compare && <RegionalBreakdown typeId={plan.id} markup={markup} floor={floor} valid={valid} onInstances={onInstances}/>}
    {plan.excluded && <p className="text-xs text-amber-300">This class is excluded from customer compute regardless of listing or selling settings.</p>}
    {error && <p role="alert" className="text-sm text-rose-300">{error}</p>}
  </div>;
}

export default function PlansTab({ initial, onInstances }: Props) {
  const [region, setRegion] = useState(initial.region ?? "");
  const [gen, setGen] = useState(initial.generation ?? "");
  const [family, setFamily] = useState(initial.family ?? "");
  const [filter, setFilter] = useState<StockFilter>(initial.stock ?? "all");
  const [search, setSearch] = useState(initial.search ?? "");
  const [listedOnly, setListedOnly] = useState(initial.listedOnly ?? false);
  const [expanded, setExpanded] = useState("");
  const { data, error, reload } = useRead<PlansResponse>("plans" + (region ? "?region=" + encodeURIComponent(region) : ""));
  const plans = data?.plans ?? [];
  const selected = data?.regions.find(r => r.id === region);
  const generations = [...new Set(plans.map(p => p.generation))].sort((a,b) => a.localeCompare(b,"en",{numeric:true}));
  const families = [...new Set(plans.map(p => p.family))].sort();
  const needle = search.trim().toLowerCase();
  const visible = plans.filter(p => (!listedOnly || (p.type_is_active && p.pricing_is_active && !p.excluded)) && (!gen || p.generation === gen) && (!family || p.family === family) &&
      (filter === "all" || p.stock[filter] > 0) &&
      [p.label, p.id, p.class, p.family].some(t => t.toLowerCase().includes(needle)))
    .sort((a,b) => a.family.localeCompare(b.family) || a.memory_mb - b.memory_mb || a.vcpus - b.vcpus || a.id.localeCompare(b.id));
  function clear() { setListedOnly(false); setExpanded(""); setRegion(""); setGen(""); setFamily(""); setFilter("all"); setSearch(""); }

  return <div className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div>
        <h2 className="font-heading text-base font-semibold">Plan catalog</h2>
        <p className={small}>Select a region to see exact stock and its list rates. Expand a type to preview markup or change visibility.</p>
      </div>
      <Refresh onClick={reload}/>
    </div>
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-[1.2fr_1.3fr_1fr_0.75fr_1fr]">
      <Filter label="Find a type"><input className={control} placeholder="Label or type ID" type="search" value={search}
        onChange={e => setSearch(e.target.value)}/></Filter>
      <Filter label="Region"><select className={control} value={region} onChange={e => { setRegion(e.target.value); setExpanded(""); }}>
        <option value="">All compute regions</option>
        {region && !selected && <option value={region}>{region}</option>}
        {data?.regions.map(r => <option key={r.id} value={r.id}>{r.label} · {r.id}{!r.is_active && " (off)"}</option>)}
      </select></Filter>
      <Filter label="Family"><select className={control} value={family} onChange={e => setFamily(e.target.value)}>
        <option value="">All families</option>
        {[...new Set([...families, ...(family ? [family] : [])])].map(item => <option key={item}>{item}</option>)}
      </select></Filter>
      <Filter label="Generation"><select className={control} value={gen} onChange={e => setGen(e.target.value)}>
        <option value="">All</option>
        {[...new Set([...generations, ...(gen ? [gen] : [])])].map(item => <option key={item}>{item}</option>)}
      </select></Filter>
      <Filter label="Stock"><select className={control} value={filter} onChange={e => setFilter(e.target.value as StockFilter)}>
        <option value="all">All states</option>
        {stockKeys.map(key => <option value={key} key={key}>{STOCK_LABELS[key]}</option>)}
      </select></Filter>
    </div>
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <div>{data && <><strong className="tabular-nums">{visible.length} of {plans.length}</strong> types · {region ? selected?.label :
        `${data.regions.length} compute regions including disabled locations`}</>}</div>
      <label className="flex items-center gap-2"><input type="checkbox" checked={listedOnly} onChange={e => setListedOnly(e.target.checked)} />Listed CPU types with sales on</label>
      <button type="button" className={link} onClick={clear}>Reset filters</button>
    </div>
    {selected && (!selected.is_active || selected.status !== "ok") &&
      <p className="text-sm text-amber-300">{selected.label} · {selected.is_active ? "Enabled" : "Disabled"} · provider status {selected.status || "unknown"}. Stock is shown independently.</p>}
    {!data ? <ReadState name="plans" error={error} retry={reload} /> : <>
      <p className={small}>
        {!region && "Rates shown are base prices. A stock filter matches at least one region. "}
        Unknown means no usable report. Stale checks predate the catalog refresh or exceed {MAX_AGE_HOURS} hours.
      </p>
      <div className={panel}>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[820px] text-left text-sm">
            <thead className={thead}><tr><th>Type and family</th><th>Resources</th><th>Provider stock</th>
              <th>List per hour</th><th>Resale estimate</th><th>Visibility</th></tr></thead>
            <tbody>{visible.map(plan => {
              const open = expanded === plan.id;
              const state = plan.excluded ? "Excluded" : !plan.type_is_active ? "Unlisted" :
                !plan.pricing_is_active ? "Sales off" : "Enabled";
              return <Fragment key={plan.id}>
                <tr className={row}>
                  <td className={cell}>
                    <button className="flex items-center gap-2 text-left hover:text-[#86b6ef]" type="button"
                      aria-expanded={open} onClick={() => setExpanded(open ? "" : plan.id)}>
                      <ChevronDown size={15} className={open ? "" : "-rotate-90"} />
                      <span><span className="block font-medium">{plan.label}</span>
                        <span className={small + " block font-mono"}>{plan.id}</span>
                        <span className={small}>{plan.generation} · {plan.family}</span></span>
                    </button>
                  </td>
                  <td className={cell + " whitespace-nowrap tabular-nums"}>
                    {plan.vcpus} vCPU · {sizes(plan.memory_mb)} RAM
                    <div className={small}>{sizes(plan.disk_mb)} disk · {plan.transfer_gb} GB transfer</div>
                  </td>
                  <td className={cell + " max-w-48"}>
                    <StockCounts counts={plan.stock}/>
                    {region && <div className={small}>{at(plan.checked_at)}</div>}
                  </td>
                  <td className={cell + " whitespace-nowrap tabular-nums"}>
                    {rate(plan.hourly_usd)}{plan.regional_compute && <span className="ml-1 text-xs text-sky-300">Regional</span>}
                    <div className={small}>Backup {rate(plan.backups_hourly_usd)}{plan.regional_backup && " · regional"}</div>
                  </td>
                  <td className={cell + " whitespace-nowrap tabular-nums"}>
                    {rate(plan.resale_hourly_usd)}/h
                    <div className={small}>{monthly(plan.resale_monthly_usd)}/mo · {plan.markup_pct}×</div>
                  </td>
                  <td className={cell}><span className={state === "Enabled" ? "text-emerald-300" : "text-muted-foreground"}>{state}</span>
                    {isStale(plan.synced_at) && <div className="text-xs text-amber-300">Stale rates</div>}
                    {!plan.has_pricing && <div className="text-xs text-amber-300">Default rules</div>}
                  </td>
                </tr>
                {open && <tr><td colSpan={6}><PricingEditor plan={plan} region={region} saved={reload} onInstances={onInstances}/></td></tr>}
              </Fragment>;
            })}</tbody>
          </table>
        </div>
        {!visible.length && <p className="p-6 text-sm text-muted-foreground">{plans.length ? "No types match these filters." : "No types synced. Run a sync from Overview."}</p>}
      </div>
    </>}
  </div>;
}
