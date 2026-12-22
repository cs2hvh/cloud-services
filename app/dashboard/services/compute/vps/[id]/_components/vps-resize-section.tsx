'use client';

import { useEffect, useState } from 'react';
import { AlertTriangle, Check, ChevronRight, Loader2, PowerOff, RefreshCw } from 'lucide-react';
import { HOURS_IN_MONTH } from '@/lib/pricing/hours';
import { formatPlanLabel } from '@/lib/pricing/plan-display';
import type { ServerData } from './types';

const families = { shared: 'Shared CPU', dedicated: 'Dedicated CPU', highmem: 'High Memory', premium: 'Premium CPU' } as const;
type Tier = keyof typeof families;
function family(plan: ResizePlan): Tier {
  if (plan.class === 'highmem' || plan.class === 'premium') return plan.class;
  return plan.tier;
}
function resizeTitle(plan: ResizePlan) {
  const name = formatPlanLabel(plan.name);
  return plan.generation && !name.toUpperCase().startsWith(plan.generation + ' ') ? plan.generation + ' ' + name : name;
}
type Props = { server: ServerData; onRefresh?: () => void };
type Specs = { vcpu: number; memoryMB: number; diskGB: number };
type ResizePlan = Specs & {
  slug: string;
  name: string;
  tier: Tier;
  class?: string;
  generation?: string | null;
  available?: boolean | null;
  hourlyUSD: number;
  monthlyUSD: number;
  isCurrent: boolean;
  fits: boolean;
  reason?: string;
};
type ResizeData = { current: Specs & { tier: string }; plans: ResizePlan[] };

const panel = '@container min-w-0 overflow-hidden rounded-xl border border-white/10 bg-[#101216] text-sm text-zinc-100';
const primary = 'inline-flex min-h-10 items-center justify-center gap-2 rounded-lg bg-sky-400 px-4 py-2 text-sm font-semibold text-slate-950 transition-colors hover:bg-sky-300 disabled:cursor-not-allowed disabled:opacity-45';
const secondary = 'inline-flex min-h-10 items-center justify-center gap-2 rounded-lg border border-white/15 px-4 py-2 text-sm font-medium text-zinc-200 transition-colors hover:bg-white/5 disabled:opacity-45';

function specs({ vcpu, memoryMB, diskGB }: Specs) {
  return `${vcpu} vCPU · ${memoryMB / 1024} GB RAM · ${diskGB} GB disk`;
}

function validRate(p: ResizePlan) {
  return Number.isFinite(p.hourlyUSD) && p.hourlyUSD > 0 && Number.isFinite(p.monthlyUSD) && p.monthlyUSD > 0;
}

function actionError(status: number, shutdown: boolean) {
  if (status === 401 || status === 403) return 'Check your sign-in and server access, then refresh.';
  if (status === 402) return 'Your balance is too low for this plan. Add credit before resizing.';
  if (status === 429) return 'Too many requests. Wait before trying again.';
  if (status >= 500 || !status) return 'The request could not be confirmed. Check server status before trying again.';
  return shutdown ? 'Could not request shutdown. Check the server status.'
    : 'This plan or server state is no longer available for resizing. Refresh the options.';
}

export function VpsResizeSection({ server, onRefresh }: Props) {
  // Never carry a selection or price confirmation across a change of server,
  // power state, allocation or backup subscription.
  const version = [server.id, server.status, server.provider, server.cpu_cores, server.memory_mb,
    server.disk_gb, server.hourly_cost, server.details?.linode?.backups_enabled,
    server.details?.provisioning?.started_at].join(':');
  return <ResizePanel key={version} server={server} onRefresh={onRefresh} />;
}

function ResizePanel({ server, onRefresh }: Props) {
  const [data, setData] = useState<ResizeData | null>(null);
  const [revision, setRevision] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [pending, setPending] = useState('');
  const [tier, setTier] = useState<Tier>('shared');

  const isRunning = server.status === 'running';
  const managed = server.provider === 'linode';
  const shutdown = isRunning && !managed;
  const eligible = server.status === 'stopped' || (isRunning && managed);
  const backups = managed && server.details?.linode?.backups_enabled === true;
  const endpoint = `/api/services/compute/vms/${server.id}/resize`;

  useEffect(() => {
    if (!eligible) return;
    const controller = new AbortController();
    async function read() {
      try {
        const res = await fetch(endpoint, { cache: 'no-store', signal: controller.signal });
        const body = await res.json();
        if (!res.ok || !body?.ok || !body.current || !Array.isArray(body.plans)) throw new Error();
        if (controller.signal.aborted) return;
        setData(body);
        const active = body.plans.find((p: ResizePlan) => p.isCurrent);
        setTier(active ? family(active) : body.current.tier === 'dedicated' ? 'dedicated' : 'shared');
      } catch {
        if (!controller.signal.aborted) setLoadFailed(true);
      }
    }
    void read();
    return () => controller.abort();
  }, [endpoint, eligible, revision]);

  function select(slug: string) {
    setSelected(slug);
    setConfirmed(false);
    setError('');
  }

  function reload() {
    select('');
    setData(null);
    setLoadFailed(false);
    setRevision(value => value + 1);
    onRefresh?.();
  }

  const current = { vcpu: Number(server.cpu_cores), memoryMB: Number(server.memory_mb), diskGB: Number(server.disk_gb) };
  const canSelect = (plan: ResizePlan) => plan.available !== null && plan.available !== false && plan.fits && !plan.isCurrent && validRate(plan) && plan.diskGB >= current.diskGB;
  const plans = (data?.plans ?? []).filter(p => !p.isCurrent && family(p) === tier)
    .sort((a, b) => a.vcpu - b.vcpu || a.memoryMB - b.memoryMB || a.hourlyUSD - b.hourlyUSD);
  const target = plans.find(p => p.slug === selected && canSelect(p));

  async function submit() {
    if (!confirmed || submitting || pending || (!shutdown && (!eligible || !target))) return;
    setSubmitting(true);
    setError('');
    try {
      const res = await fetch(shutdown ? '/api/services/compute/vms/power' : endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(shutdown ? { serverId: server.id, action: 'stop' } : { planSlug: target!.slug }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok || !body?.ok) {
        setError(actionError(res.ok ? 0 : res.status, shutdown));
        return;
      }
      if (shutdown) {
        setPending(res.status === 202 || body.pending
          ? 'Shutdown requested. Waiting for the server to stop.'
          : 'Shutdown requested. Resize options appear when the server reports stopped.');
      } else {
        setPending('Resize requested. Wait for the updated plan and power status before making another change.');
      }
      onRefresh?.();
    } catch {
      setError(actionError(0, shutdown));
    } finally {
      setSubmitting(false);
      setConfirmed(false);
    }
  }

  if (pending || server.status === 'provisioning') {
    return (
      <div className={`${panel} flex flex-wrap items-center justify-between gap-4 p-5`}>
        <p role="status" className="flex min-w-0 flex-1 items-center gap-3 text-zinc-300">
          <Loader2 className="size-4 shrink-0 animate-spin text-sky-300" />
          {pending || 'A server operation is in progress. Plans will return when it finishes.'}
        </p>
        {onRefresh && <button type="button" className={secondary} onClick={onRefresh}><RefreshCw size={14} />Check status</button>}
      </div>
    );
  }

  if (!eligible && !shutdown) {
    return <p className={`${panel} p-5 text-zinc-400`}>Resize is unavailable in the current server state.</p>;
  }

  if (shutdown) {
    return (
      <div className={`${panel} space-y-4 p-5 sm:p-6`}>
        <h3 className="flex items-center gap-2 text-base font-semibold tracking-tight"><PowerOff size={18} className="text-amber-300" />Stop before resizing</h3>
        <p className="leading-relaxed text-zinc-400">This server must be stopped to change plans. Save your work first. Stopping interrupts all connections and billing continues.</p>
        <label className="flex items-start gap-2.5 text-zinc-200">
          <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-sky-400" checked={confirmed} disabled={submitting} onChange={e => setConfirmed(e.target.checked)} />
          <span className="break-words">I’m ready to stop {server.name}.</span>
        </label>
        {error && <p role="alert" className="text-amber-200">{error}</p>}
        <button type="button" onClick={submit} disabled={!confirmed || submitting} className={secondary}>
          {submitting && <Loader2 className="size-4 animate-spin" />}Stop server
        </button>
      </div>
    );
  }

  if (loadFailed) {
    return <div className={`${panel} flex flex-wrap items-center justify-between gap-3 p-5`}>
      <p role="alert" className="text-amber-200">Resize options are temporarily unavailable.</p>
      <button type="button" onClick={reload} className={secondary}><RefreshCw size={14} />Retry</button>
    </div>;
  }
  if (!data) return <div role="status" className={`${panel} flex items-center gap-2 p-5 text-zinc-400`}><Loader2 className="size-4 animate-spin" />Loading plans…</div>;

  return (
    <div className={panel}>
      <div className="flex flex-wrap items-start justify-between gap-3 p-5 sm:p-6">
        <div>
          <h3 className="text-base font-semibold tracking-tight">Current plan</h3>
          <p className="mt-1 text-zinc-300">{specs(current)}</p>
          {Number(server.hourly_cost) > 0 && <p className="mt-1 text-xs tabular-nums text-zinc-400">${Number(server.hourly_cost).toFixed(5)}/hour</p>}
        </div>
        <button type="button" onClick={reload} disabled={submitting} className={secondary}><RefreshCw size={14} />Refresh plans</button>
      </div>
      <div className="space-y-3 border-y border-white/10 bg-black/15 px-4 py-4 sm:px-6">
        <div className="inline-flex flex-wrap max-w-full gap-1 rounded-lg border border-white/10 bg-[#090b0e] p-1" role="group" aria-label="CPU type">
          {(Object.keys(families) as Tier[]).filter(option => option === 'shared' || option === 'dedicated' ||
            data?.plans.some(p => family(p) === option)).map(option => (
            <button type="button" key={option} aria-pressed={tier === option} disabled={submitting}
              onClick={() => { setTier(option); select(''); }}
              className={`rounded-md px-3 py-2 text-xs font-medium transition-colors sm:text-sm ${tier === option ? 'bg-sky-400/15 text-sky-200' : 'text-zinc-400 hover:text-white'}`}>
              {families[option]}
            </button>
          ))}
        </div>
        <p className="text-xs leading-5 text-zinc-400">
          Monthly estimates use {HOURS_IN_MONTH} hours. {backups && <span className="text-sky-200">Available plan prices include your backup subscription.</span>}
        </p>
      </div>

      <div className="max-h-[24rem] divide-y divide-white/[0.07] overflow-y-auto" role="group" aria-label="Available plans">
        {!plans.length && <p className="p-5 text-zinc-400">No other plans in this CPU tier.</p>}
        {plans.map(plan => {
          const active = selected === plan.slug;
          const available = canSelect(plan);
          return (
            <button key={plan.slug} type="button" aria-pressed={active} disabled={submitting || !available}
              onClick={() => select(active ? '' : plan.slug)}
              className={`grid w-full min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-1.5 px-4 py-4 text-left transition-colors @min-[560px]:grid-cols-[auto_minmax(0,1fr)_auto] @min-[560px]:items-center sm:px-6 disabled:cursor-not-allowed ${active ? 'bg-sky-400/10' : available ? 'hover:bg-white/5' : 'text-zinc-400'}`}>
              <span aria-hidden="true" className={`mt-0.5 flex size-4 items-center justify-center rounded-full border ${active ? 'border-sky-400 bg-sky-400 text-slate-950' : 'border-white/25'}`}>
                {active && <Check size={12} />}
              </span>
              <span className="min-w-0">
                <span className="block break-words font-medium">{resizeTitle(plan)}</span>
                <span className="mt-1 block text-xs leading-5 text-zinc-400">{specs(plan)}</span>
              </span>
              <span className="col-start-2 tabular-nums @min-[560px]:col-start-3 @min-[560px]:text-right">
                {available ? <>
                  <span className="font-semibold">${plan.monthlyUSD.toFixed(2)}<span className="font-normal text-zinc-400">/month</span></span>
                  <span className="ml-2 text-xs text-zinc-400 @min-[560px]:ml-0 @min-[560px]:mt-1 @min-[560px]:block">${plan.hourlyUSD.toFixed(5)}/hour</span>
                </> : <span className="block max-w-52 text-xs leading-5 text-amber-200/85">{plan.reason || (plan.available === null ? 'Capacity unconfirmed' : 'Unavailable')}</span>}
              </span>
            </button>
          );
        })}
      </div>

      {target && (
        <div className="space-y-4 border-t border-sky-400/20 bg-sky-400/[0.04] p-5 sm:p-6">
          <h3 className="flex items-center gap-2 text-base font-semibold tracking-tight">
            Review resize <ChevronRight size={16} className="shrink-0 text-sky-300" /><span className="min-w-0 break-words">{resizeTitle(target)}</span>
          </h3>
          <div className="space-y-1.5">
            <p className="text-zinc-300">{specs(target)}</p>
            <p className="font-medium tabular-nums">${target.hourlyUSD.toFixed(5)}/hour · ${target.monthlyUSD.toFixed(2)}/month estimated{backups && ' including backups'}</p>
          </div>
          <div className="flex items-start gap-2.5 text-sm leading-relaxed text-amber-100">
            <AlertTriangle className="mt-1 size-4 shrink-0" />
            <p>
              {isRunning ? 'Expect downtime and a restart. Save your work and back up important data before continuing.'
                : 'Keep the server stopped during the resize. Check its power state before starting it again.'}{' '}
              {target.diskGB > current.diskGB ? `Disk capacity grows from ${current.diskGB} GB to ${target.diskGB} GB. ` : 'Disk capacity stays the same. '}
              You cannot shrink it here.
            </p>
          </div>
          <label className="flex items-start gap-2.5 leading-5 text-zinc-200">
            <input type="checkbox" checked={confirmed} disabled={submitting} onChange={e => setConfirmed(e.target.checked)}
              className="mt-0.5 size-4 shrink-0 accent-sky-400" />
            <span className="min-w-0 break-words">I confirm the plan and rate change for {server.name}.</span>
          </label>
          {error && <p role="alert" className="text-amber-200">{error}</p>}
          <div className="flex flex-col gap-2 sm:flex-row">
            <button type="button" className={primary} disabled={!confirmed || submitting} onClick={submit}>
              {submitting && <Loader2 size={15} className="animate-spin" />}Confirm resize
            </button>
            <button type="button" className={secondary} onClick={() => select('')} disabled={submitting}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  );
}
