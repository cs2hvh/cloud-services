"use client";

import { useState } from "react";
import Link from "next/link";
import { ArrowUpRight, BarChart3, Boxes, Globe2, HardDrive, Tag } from "lucide-react";
import { PageHeader } from "@admin/components/page-header";
import { link } from "./common";
import type { InstanceFilter, PlanFilter } from "./catalog";
import OverviewTab from "./overview-tab";
import PlansTab from "./plans-tab";
import RegionsTab from "./regions-tab";
import ImagesTab from "./images-tab";
import InstancesTab from "./instances-tab";

const tabs = [
  ["overview", "Overview", BarChart3], ["plans", "Plans", Tag], ["regions", "Regions", Globe2],
  ["images", "Images", HardDrive], ["instances", "Instances", Boxes],
] as const;
type Tab = typeof tabs[number][0];

export default function LinodeAdmin() {
  const [tab, setTab] = useState<Tab>("overview");
  const [plans, setPlans] = useState<PlanFilter>({});
  const [instances, setInstances] = useState<InstanceFilter>({});
  function showPlans(filter: PlanFilter) { setPlans(filter); setTab("plans"); }
  function showInstances(filter: InstanceFilter) { setInstances(filter); setTab("instances"); }

  return <div className="min-w-0">
    <PageHeader title="Linode" description="Manage compute availability, resale pricing and deployment settings."
      actions={<Link className={link} href="/servers">Server inventory <ArrowUpRight size={15}/></Link>} />
    <nav aria-label="Linode administration" className="mb-6 flex gap-1 overflow-x-auto border-b border-border">
      {tabs.map(([key, label, Icon]) => (
        <button key={key} type="button" aria-current={tab === key ? "page" : undefined}
          onClick={() => { if (key === "plans") setPlans({}); if (key === "instances") setInstances({}); setTab(key); }}
          className={`flex shrink-0 items-center gap-2 border-b-2 px-4 py-3 text-sm font-medium transition-colors ${tab === key
            ? "border-[#3987e5] text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"}`}>
          <Icon size={15} />{label}
        </button>
      ))}
    </nav>
    {tab === "overview" && <OverviewTab onPlans={showPlans} onTab={setTab} />}
    {tab === "plans" && <PlansTab initial={plans} onInstances={showInstances} />}
    {tab === "regions" && <RegionsTab onPlans={showPlans} onInstances={showInstances} />}
    {tab === "images" && <ImagesTab />}
    {tab === "instances" && <InstancesTab initial={instances} onPlans={showPlans} />}
  </div>;
}
