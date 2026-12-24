"use client";

import { useEffect, useState } from "react";
import {
  Server,
  CircleCheck,
  CircleAlert,
  CircleDashed,
  DollarSign,
  TrendingUp,
  RefreshCw,
  ExternalLink,
} from "lucide-react";
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
} from "recharts";
import Link from "next/link";
import api from "@/lib/axios/axios";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@admin/components/page-header";
import { StatCard } from "@admin/components/stat-card";
import { ChartCard, ChartTooltip } from "@admin/components/chart-card";
import { SERIES, CHROME, STATUS, axisProps } from "@admin/lib/chart-theme";
import { ProvisionHolds } from "./provision-holds";
import { ServersTable } from "./servers-table";
import type { CostReport } from "@admin/lib/compute-costs";
import { CostPanel } from "./cost-panel";
import type { FleetOverview } from "./types";

const money = (n: number) =>
  n.toLocaleString("en-US", { style: "currency", currency: "USD" });

export function ServersFleet() {
  const [overview, setOverview] = useState<FleetOverview | null>(null);
  const [costs, setCosts] = useState<CostReport | null>(null);
  const [costLoading, setCostLoading] = useState(true);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let active = true;
    setOverview(null);
    api.get<FleetOverview>("/admin/servers/overview")
      .then(res => { if (active) setOverview(res.data ?? null); })
      .catch(() => { if (active) setOverview(null); });
    return () => { active = false; };
  }, [reloadKey]);

  useEffect(() => {
    let active = true;
    setCostLoading(true);
    setCosts(null);
    api.get<{summary: CostReport}>("/admin/linode/costs")
      .then(res => { if (active) setCosts(res.data?.summary ?? null); })
      .catch(() => { if (active) setCosts(null); })
      .finally(() => { if (active) setCostLoading(false); });
    return () => { active = false; };
  }, [reloadKey]);

  const refreshAll = () => setReloadKey((k) => k + 1);

  const t = overview?.totals;

  return (
    <div>
      <PageHeader
        title="Servers"
        description="Manage customer virtual machines across Linode and Proxmox."
        actions={
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" onClick={refreshAll}>
              <RefreshCw className="size-4" />Refresh fleet
            </Button>
            <Button asChild size="sm" variant="outline">
              <Link href="/servers/linode">
                Linode console
                <ExternalLink className="ml-2 h-3.5 w-3.5" />
              </Link>
            </Button>
            <Button asChild size="sm" variant="outline">
              <Link href="/servers/networking" prefetch={false}>Networking</Link>
            </Button>
          </div>
        }
      />

      <ServersTable onChanged={refreshAll} revision={reloadKey} />
      <ProvisionHolds revision={reloadKey} />

      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 mt-7 mb-3">
        <h2 className="font-heading text-base font-semibold">Fleet overview</h2>
        <span className="text-xs text-muted-foreground">All customers and regions · independent of inventory filters</span>
      </div>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <StatCard label="Total servers" value={t ? t.servers : "—"} icon={Server} />
        <StatCard
          label="Running"
          value={t ? t.running : "—"}
          icon={CircleCheck}
          tone="good"
          hint={t ? `${t.stopped} stopped · ${t.suspended} suspended` : undefined}
        />
        <StatCard
          label="Provisioning"
          value={t ? t.provisioning : "—"}
          icon={CircleDashed}
          tone={t && t.provisioning > 0 ? "warning" : undefined}
        />
        <StatCard
          label="Issues"
          value={t ? t.issues : "—"}
          icon={CircleAlert}
          tone={t && t.issues > 0 ? "critical" : undefined}
          hint="failed + error"
        />
        <StatCard
          label="MRR (est.)"
          value={t ? money(t.mrr) : "—"}
          icon={DollarSign}
          hint="sum of monthly rates, billable servers"
        />
        <StatCard
          label="Linode margin (est.)"
          value={costs?.estimated_margin_pct != null ? `${costs.estimated_margin_pct.toFixed(1)}%` : "—"}
          icon={TrendingUp}
          hint={costs ? `${costs.matched} of ${costs.inventory} matched` : costLoading ? "Checking" : "Unavailable"}
        />
      </div>

      <CostPanel costs={costs} loading={costLoading} retry={refreshAll} />

      {/* Charts row */}
      <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-3">
        <ChartCard title="New servers" subtitle="created per week, last 12 weeks">
          <div className="h-52">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={overview?.createdSeries ?? []} margin={{ top: 4, right: 4, left: -18, bottom: 0 }}>
                <defs>
                  <linearGradient id="fleetCreated" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={SERIES[0]} stopOpacity={0.28} />
                    <stop offset="100%" stopColor={SERIES[0]} stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid vertical={false} stroke={CHROME.grid} />
                <XAxis dataKey="week" {...axisProps} interval="preserveStartEnd" />
                <YAxis {...axisProps} allowDecimals={false} width={38} />
                <Tooltip content={<ChartTooltip />} cursor={{ stroke: CHROME.baseline }} />
                <Area
                  type="monotone"
                  dataKey="count"
                  name="Created"
                  stroke={SERIES[0]}
                  strokeWidth={2}
                  fill="url(#fleetCreated)"
                  dot={false}
                  activeDot={{ r: 3 }}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </ChartCard>

        <ChartCard title="Servers by region" subtitle="current fleet">
          <div className="h-52">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={overview?.byRegion ?? []} margin={{ top: 4, right: 4, left: -18, bottom: 0 }}>
                <CartesianGrid vertical={false} stroke={CHROME.grid} />
                <XAxis dataKey="region" {...axisProps} interval={0} angle={-30} textAnchor="end" height={46} />
                <YAxis {...axisProps} allowDecimals={false} width={38} />
                <Tooltip content={<ChartTooltip />} cursor={{ fill: "rgba(255,255,255,0.04)" }} />
                <Bar dataKey="count" name="Servers" fill={SERIES[0]} radius={[4, 4, 0, 0]} maxBarSize={28} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </ChartCard>

        <ChartCard title="Fleet composition" subtitle="provider and status split">
          <CompositionBars overview={overview} />
        </ChartCard>
      </div>

    </div>
  );
}

/** Two labeled single-row part-to-whole bars: provider split and status split. */
function CompositionBars({ overview }: { overview: FleetOverview | null }) {
  if (!overview || overview.totals.servers === 0) {
    return (
      <div className="flex h-52 items-center justify-center text-sm text-muted-foreground">
        {overview ? "No servers yet" : "Overview unavailable"}
      </div>
    );
  }

  const total = overview.totals.servers;
  const providers = [
    { label: "Linode", count: overview.totals.linode, color: SERIES[0] },
    { label: "Proxmox", count: overview.totals.proxmox, color: SERIES[1] },
  ].filter((p) => p.count > 0);

  const statusColor: Record<string, string> = {
    running: STATUS.good,
    provisioning: STATUS.warning,
    suspended: STATUS.warning,
    stopped: STATUS.neutral,
    failed: STATUS.critical,
    error: STATUS.critical,
  };
  const statuses = [...overview.byStatus]
    .sort((a, b) => b.count - a.count)
    .map((s) => ({
      label: s.status,
      count: s.count,
      color: statusColor[s.status] ?? STATUS.neutral,
    }));

  const Row = ({ title, parts }: { title: string; parts: { label: string; count: number; color: string }[] }) => (
    <div>
      <div className="mb-1.5 text-xs text-muted-foreground">{title}</div>
      <div className="flex h-3 w-full gap-0.5 overflow-hidden rounded-full">
        {parts.map((p) => (
          <div
            key={p.label}
            className="h-full rounded-sm"
            style={{ width: `${Math.max(2, (p.count / total) * 100)}%`, backgroundColor: p.color }}
            title={`${p.label}: ${p.count}`}
          />
        ))}
      </div>
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
        {parts.map((p) => (
          <span key={p.label} className="inline-flex items-center gap-1.5 text-xs">
            <span className="h-2 w-2 rounded-full" style={{ backgroundColor: p.color }} />
            <span className="capitalize text-muted-foreground">{p.label}</span>
            <span className="font-medium tabular-nums">{p.count}</span>
          </span>
        ))}
      </div>
    </div>
  );

  return (
    <div className="flex h-52 flex-col justify-center gap-6">
      <Row title="By provider" parts={providers} />
      <Row title="By status" parts={statuses} />
    </div>
  );
}
