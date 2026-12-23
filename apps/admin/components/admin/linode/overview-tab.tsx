"use client";

import { useState } from "react";
import { AlertTriangle, ArrowUpRight, CheckCircle2, Globe2, HardDrive, Loader2, RefreshCw, Tag, Wallet } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useConfirm } from "@/components/ui/confirm";
import { StatCard } from "@admin/components/stat-card";
import { type Counts, type PlanFilter, MAX_AGE_HOURS, stockKeys, STOCK_LABELS, total } from "./catalog";
import { control, Freshness, link, panel, ReadState, Refresh, request, small, useRead } from "./common";

type Provider = "linode" | "proxmox";
type Status = {
  token: { valid: boolean; restricted?: boolean };
  catalog: {
    regions: number; enabledRegions: number; types: number; listedTypes: number;
    images: number; pricingRows: number; lastSyncedAt: string | null; coverage: Counts;
  };
  settings: { linodeDeployEnabled: boolean; computeProvider: Provider };
};
type Props = {
  onPlans: (filter: PlanFilter) => void;
  onTab: (tab: "regions" | "images") => void;
};
type Sync = { skipped?: boolean; summary?: {
  regions: number; types: number; availabilityPairs: number; backupOverrides: number; availabilityFailures: string[];
} };

export default function OverviewTab({ onPlans, onTab }: Props) {
  const confirm = useConfirm();
  const [busy, setBusy] = useState(false);
  const [warning, setWarning] = useState("");
  const { data, reload, error } = useRead<Status>("status");
  if (!data) return <ReadState name="provider status" error={error} retry={reload}/>;
  const { token, catalog, settings } = data;
  const counts = catalog.coverage;

  async function sync() {
    setBusy(true);
    setWarning("");
    try {
      const result = await request<Sync>("sync", { method: "POST" });
      const summary = result.summary;
      if (result.skipped) toast.info("A catalog sync is already running. Refresh when it finishes.");
      else if (summary) {
        if (summary.availabilityFailures?.length) setWarning("Stock reports unavailable for " + summary.availabilityFailures.join(", ") + ". Check the affected regions before enabling sales.");
        else toast.success(`Synced ${summary.types} types, ${summary.regions} regions, ${summary.availabilityPairs} stock reports and ${summary.backupOverrides} backup overrides.`);
        reload();
      } else setWarning("Sync could not be verified. Refresh before retrying.");
    } catch { setWarning("Sync failed. Check provider access, then refresh the catalog."); }
    finally { setBusy(false); }
  }

  async function change(patch: { linode_deploy_enabled: boolean } | { compute_provider: Provider }) {
    const routing = "compute_provider" in patch;
    const title = routing ? `Use ${patch.compute_provider} for new deployments?` :
      patch.linode_deploy_enabled ? "Enable new Linode deployments?" : "Pause new Linode deployments?";
    if (!await confirm({
      title, description: "This changes provisioning for new customers and existing accounts. Existing VMs retain their current provider.",
      confirmText: "Apply change", danger: routing ? patch.compute_provider === "proxmox" : !patch.linode_deploy_enabled,
    })) return;
    setBusy(true);
    try {
      const saved = await request<Status["settings"]>("settings", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch) });
      if (routing ? saved.computeProvider !== patch.compute_provider : saved.linodeDeployEnabled !== patch.linode_deploy_enabled) {
        throw new Error("Unconfirmed");
      }
      toast.success("Deployment settings saved");
      reload();
    } catch { toast.error("Settings change unconfirmed. Refresh before retrying."); }
    finally { setBusy(false); }
  }

  return <div className="space-y-5">
    <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
      <StatCard icon={Globe2} label="Compute regions" value={catalog.enabledRegions} hint={`Enabled · ${catalog.regions} regions synced`}/>
      <StatCard icon={Tag} label="Listed CPU types" value={catalog.listedTypes} hint={`Sales enabled · ${catalog.types} total types`}/>
      <StatCard icon={HardDrive} label="Public images" value={catalog.images} hint="Includes inactive images"/>
      <StatCard icon={Wallet} label="Pricing coverage" value={`${catalog.pricingRows} / ${catalog.types}`} hint="Types with pricing rules"/>
    </div>
    {warning && <p role="alert" className="rounded-lg border border-amber-500/25 bg-amber-400/5 p-3 text-sm text-amber-200">{warning}</p>}
    <section className={panel + " p-5"}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-heading font-semibold">Regional stock coverage</h2>
          <p className={small}>{total(counts).toLocaleString("en-US")} combinations of listed CPU types and compute regions, including disabled locations.</p>
        </div>
        <button className={link} onClick={() => onTab("regions")}>Compare regions <ArrowUpRight size={14}/></button>
      </div>
      <div className="mt-4 grid grid-cols-2 gap-2 md:grid-cols-4">
        {stockKeys.map(stock => <button type="button" key={stock} className="rounded-lg border border-border bg-background/40 p-3 text-left transition-colors hover:bg-muted"
          onClick={() => onPlans({ listedOnly:true, stock })}>
          <span className="flex items-center justify-between text-sm text-muted-foreground">{STOCK_LABELS[stock]}<ArrowUpRight size={13}/></span>
          <span className={`mt-2 block text-xl font-semibold tabular-nums ${stock === "stale" && counts.stale ? "text-amber-300" : ""}`}>{counts[stock].toLocaleString("en-US")}</span>
        </button>)}
      </div>
      <p className={small + " mt-3"}>Missing reports are unknown. Checks before the latest type or region sync, or older than {MAX_AGE_HOURS} hours, are stale. Select a count to see types with matching reports.</p>
    </section>

    <div className="grid gap-4 xl:grid-cols-2">
      <section className={panel + " space-y-4 p-5"}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-heading font-semibold">Provider connection</h2>
          <Refresh onClick={reload} disabled={busy} />
        </div>
        <p className="flex items-center gap-2 text-sm">
          {token.valid ? <CheckCircle2 className="text-emerald-400" size={16}/> : <AlertTriangle className="text-amber-300" size={16}/>}
          {token.valid ? "Profile check passed" : "Provider connection unverified"}{token.restricted && " · restricted profile"}
        </p>
        <div className="flex flex-wrap justify-between gap-2 border-t border-border pt-4 text-sm">
          <span className="text-muted-foreground">Latest region sync</span>
          <Freshness value={catalog.lastSyncedAt}/>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button disabled={busy} size="sm" onClick={() => void sync()}>
            {busy ? <Loader2 size={15} className="animate-spin"/> : <RefreshCw size={15}/>} Sync now
          </Button>
          <button onClick={() => onTab("images")} className={link}>Review images <ArrowUpRight size={14}/></button>
        </div>
      </section>
      <section className={panel + " space-y-4 p-5"}>
        <h2 className="font-heading font-semibold">New deployments</h2>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div><p className="text-sm font-medium">Linode provisioning</p>
            <p className={small}>Existing instances remain manageable.</p></div>
          <label className="flex items-center gap-2 text-sm">
            {settings.linodeDeployEnabled ? "Enabled" : "Paused"}
            <Switch aria-label="Linode provisioning" checked={settings.linodeDeployEnabled} disabled={busy}
              onCheckedChange={enabled => void change({ linode_deploy_enabled: enabled })}/>
          </label>
        </div>
        <label className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4 text-sm font-medium">Compute provider
          <select className={control} disabled={busy} value={settings.computeProvider}
            onChange={e => void change({ compute_provider: e.target.value as Provider })}>
            <option value="linode">Linode</option><option value="proxmox">Proxmox</option>
          </select>
        </label>
      </section>
    </div>
  </div>;
}
