'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { AlertTriangle, ChevronDown, ChevronLeft, ChevronRight, Download, HardDrive, Plus, RefreshCw, Search, Server, X } from 'lucide-react';

import { useSession } from '@/app/dashboard/provider';
import { createClient } from '@/lib/supabase/client';
import {
  emptyFilters, inventoryCsv, loadFleet, regionName, rowStatus, sortOptions, visibleRows, VPS_PATH,
  type FleetRow, type HostRegion, type RegionDirectory, type Sort,
} from './_components/fleet';
import { FleetSummary, focus, heading, headingFont, primary, secondary } from './_components/fleet-summary';
import { FleetRows } from './_components/fleet-rows';
import { FleetTools } from './_components/fleet-tools';

function useFleet(owner: string) {
  const client = useMemo(() => createClient(), []);
  const [rows, setRows] = useState<FleetRow[] | null>(null);
  const [hosts, setHosts] = useState<RegionDirectory>(new Map());
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [updated, setUpdated] = useState('');
  const sequence = useRef(0);
  const knownIds = useRef(new Set<number>());

  const refresh = useCallback(async () => {
    const request = ++sequence.current;
    setLoading(true);
    try {
      const result = await loadFleet(client, owner);
      if (request !== sequence.current) return;
      knownIds.current = new Set(result.map(row => row.id));
      setRows(result);
      setUpdated(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
      setFailed(false);
    } catch {
      if (request === sequence.current) setFailed(true);
    } finally {
      if (request === sequence.current) setLoading(false);
    }
  }, [client, owner]);

  useEffect(() => {
    void refresh();
    // Never append a raw change payload. A new snapshot preserves ownership,
    // projected fields and lifecycle exclusions across inserts and updates.
    let timer: ReturnType<typeof setTimeout> | undefined;
    function scheduleRefresh() {
      if (timer) return;
      timer = setTimeout(() => { timer = undefined; void refresh(); }, 750);
    }
    const table = { schema: 'public', table: 'servers' };
    const own = { ...table, filter: 'owner_id=eq.' + owner };
    const channel = client.channel('vm-fleet-' + owner)
      .on('postgres_changes', { ...own, event: 'INSERT' }, scheduleRefresh)
      .on('postgres_changes', { ...own, event: 'UPDATE' }, scheduleRefresh)
      .on('postgres_changes', { ...table, event: 'DELETE' }, event => {
        if (knownIds.current.has(Number(event.old?.id))) scheduleRefresh();
      }).subscribe();
    window.addEventListener('focus', scheduleRefresh);
    return () => {
      sequence.current++;
      clearTimeout(timer);
      void client.removeChannel(channel);
      window.removeEventListener('focus', scheduleRefresh);
    };
  }, [refresh, owner, client]);

  const needsHostRegions = rows?.some(row => row.provider !== 'linode' && row.location);
  useEffect(() => {
    if (!needsHostRegions) return;
    const controller = new AbortController();
    fetch('/api/services/compute/host-regions', { signal: controller.signal })
      .then(res => res.json()).then(result => {
        if (result?.ok && Array.isArray(result.regions)) {
          setHosts(new Map(result.regions.map((row: HostRegion) => [String(row.id), row])));
        }
      })
      .catch(() => { /* The machine list remains usable without host labels. */ });
    return () => controller.abort();
  }, [needsHostRegions]);

  return { rows, hosts, loading, failed, updated, refresh };
}

function Select({ label, value, options, onChange }: {
  label: string; value: string; options: Record<string, string>; onChange: (next: string) => void;
}) {
  return (
    <label className="relative min-w-0">
      <select aria-label={label} value={value} onChange={event => onChange(event.target.value)}
        className={`h-9 w-full cursor-pointer appearance-none truncate rounded-lg border border-white/10 bg-[#17181b] pl-3 pr-8 text-[13px] text-zinc-200 [color-scheme:dark] hover:border-zinc-600 ${focus}`}>
        {Object.entries(options).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
      </select>
      <ChevronDown aria-hidden className="pointer-events-none absolute right-2.5 top-1/2 size-3.5 -translate-y-1/2 text-zinc-400" />
    </label>
  );
}

function Inventory({ rows, hosts, refresh, stale }: {
  rows: FleetRow[]; hosts: RegionDirectory; refresh: () => void; stale: boolean;
}) {
  const [filters, setFilters] = useState(emptyFilters);
  const [sort, setSort] = useState<Sort>('newest');
  const [page, setPage] = useState(0);
  const [size, setSize] = useState(10);
  const input = useRef<HTMLInputElement>(null);
  const matches = useMemo(() => visibleRows(rows, hosts, filters, sort), [filters, hosts, rows, sort]);
  const lastPage = Math.max(0, Math.ceil(matches.length / size) - 1);
  const current = Math.min(page, lastPage);
  const start = current * size;
  const active = Object.values(filters).some(Boolean);
  const statuses = new Set(rows.map(row => row.status || 'unknown'));
  const regions = new Set(rows.map(row => regionName(row, hosts)));
  // Preserve the selected value when a realtime update removes the last match.
  if (filters.status) statuses.add(filters.status);
  if (filters.region) regions.add(filters.region);
  function update(changes: Partial<typeof filters>) {
    setFilters(prev => ({ ...prev, ...changes }));
    setPage(0);
  }
  function exportRows() {
    const url = URL.createObjectURL(new Blob([inventoryCsv(matches, hosts)], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'virtual-machines-' + new Date().toISOString().slice(0, 10) + '.csv';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (event.key !== '/' || event.altKey || event.metaKey || event.ctrlKey || event.defaultPrevented) return;
      const target = event.target as HTMLElement;
      if (target.isContentEditable || target.closest?.('input, textarea, select, [role=dialog], [role=alertdialog], [role=menu]')) return;
      event.preventDefault();
      input.current?.focus();
    }
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  }, []);

  return (
    <section aria-label="Server inventory" className="rounded-xl border border-white/10 bg-[#111215]">
      <div className="grid grid-cols-2 gap-2 p-3 @2xl:grid-cols-4 @5xl:grid-cols-[minmax(14rem,1fr)_repeat(4,8.5rem)] @4xl:p-4">
        <label className="relative col-span-2 flex h-9 items-center gap-2 rounded-lg border border-white/10 bg-[#0a0a0b] px-3 focus-within:border-sky-400 @2xl:col-span-4 @5xl:col-span-1">
          <Search aria-hidden className="size-4 shrink-0 text-zinc-500" />
          <input ref={input} type="search" aria-label="Search virtual machines" autoComplete="off"
            placeholder="Search by name, IP, OS or plan"
            className="min-w-0 flex-1 text-[13px] text-zinc-100 outline-none placeholder:text-zinc-500"
            value={filters.text} onChange={event => update({ text: event.target.value })} />
          {!filters.text && <kbd aria-hidden className="hidden rounded border border-white/15 px-1.5 text-xs text-zinc-400 sm:inline">/</kbd>}
        </label>
        <Select label="Status" value={filters.status} onChange={status => update({ status })}
          options={{ '': 'All statuses', ...Object.fromEntries([...statuses].sort().map(s => [s, rowStatus(s).label])) }} />
        <Select label="Region" value={filters.region} onChange={region => update({ region })}
          options={{ '': 'All regions', ...Object.fromEntries([...regions].sort().map(r => [r, r])) }} />
        <Select label="Backup status" value={filters.backups} onChange={backups => update({ backups })}
          options={{ '': 'All backups', true: 'Backups on', false: 'Backups off', unknown: 'Unreported' }} />
        <Select label="Sort machines" value={sort} onChange={next => { setSort(next as Sort); setPage(0); }} options={sortOptions} />
      </div>
      {active && (
        <div className="flex items-center justify-between gap-2 px-4 pb-3 text-xs text-zinc-400">
          <span role="status">{matches.length} of {rows.length} machines</span>
          <button type="button" className={`inline-flex items-center gap-1.5 rounded-sm text-sky-300 hover:text-sky-200 ${focus}`}
            onClick={() => { update(emptyFilters); input.current?.focus(); }}><X className="size-3.5" />Clear filters</button>
        </div>
      )}
      {matches.length ? (
        <FleetRows rows={matches.slice(start, start + size)} hosts={hosts} refresh={refresh} stale={stale} />
      ) : (
        <div className="border-t border-white/10 px-4 py-14 text-center">
          <Search className="mx-auto mb-3 size-5 text-zinc-400" />
          <h2 className="font-medium">No matching machines</h2>
          <p className="mt-1 text-sm text-zinc-400">Try a different search or clear your filters.</p>
        </div>
      )}
      {matches.length > 0 && (
        <nav aria-label="Inventory pages" className="flex flex-wrap items-center justify-between gap-3 border-t border-white/10 px-4 py-3 text-xs text-zinc-400">
          <div className="flex flex-wrap items-center gap-4">
            <span aria-live="polite" className="tabular-nums">{start + 1}–{Math.min(start + size, matches.length)} of {matches.length}</span>
            <button type="button" disabled={stale} onClick={exportRows} title="Export all matching machines"
              className={`inline-flex items-center gap-1.5 rounded py-1.5 text-zinc-300 hover:text-sky-300 disabled:opacity-50 ${focus}`}>
              <Download className="size-3.5" />Export CSV
            </button>
          </div>
          <div className="flex items-center gap-2">
            <Select label="Machines per page" value={String(size)} options={{ 10: '10 per page', 25: '25 per page', 50: '50 per page' }}
              onChange={next => { setSize(Number(next)); setPage(0); }} />
            <button type="button" className={`${secondary} !size-9 !px-0 disabled:!opacity-30`} aria-label="Previous page"
              onClick={() => setPage(current - 1)} disabled={!current}><ChevronLeft className="size-4" /></button>
            <button type="button" className={`${secondary} !size-9 !px-0 disabled:!opacity-30`} aria-label="Next page"
              onClick={() => setPage(current + 1)} disabled={current >= lastPage}><ChevronRight className="size-4" /></button>
          </div>
        </nav>
      )}
    </section>
  );
}

function FleetPage({ owner }: { owner: string }) {
  const { rows, hosts, failed, loading, updated, refresh } = useFleet(owner);
  return (
    <div className="min-h-full bg-[#0a0a0b] px-4 py-7 text-zinc-50 sm:px-8 lg:px-10">
      <div className="@container mx-auto max-w-[1440px] space-y-6">
        <header>
          <Link href="/dashboard/services/compute" className={`mb-3 inline-flex items-center gap-1 rounded-sm text-xs text-zinc-400 hover:text-sky-300 ${focus}`}>
            <ChevronLeft className="size-3.5" />Compute
          </Link>
          <div className="flex flex-wrap items-center justify-between gap-4">
            <h1 className={heading} style={headingFont}>Virtual machines</h1>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className={secondary} onClick={refresh} disabled={loading} aria-label="Refresh machines" title="Refresh machines">
                <RefreshCw className={`size-4 ${loading ? 'animate-spin' : ''}`} />
              </button>
              <FleetTools rows={rows ?? []} owner={owner} disabled={failed || loading} refresh={refresh} />
              <Link href="/dashboard/services/compute/images" className={secondary}><HardDrive className="size-4" />Images</Link>
              <Link href={VPS_PATH + '/new'} className={primary}><Plus className="size-4" />Create VM</Link>
            </div>
          </div>
        </header>

        {failed && (
          <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-amber-300/20 bg-amber-300/5 p-4 text-sm text-amber-100">
            <AlertTriangle className="size-4" />
            <span className="min-w-48 flex-1">Couldn’t load the machine list.{rows?.length ? ' Showing the last available snapshot.' : ''}</span>
            <button type="button" onClick={refresh} disabled={loading} className={secondary}>Retry</button>
          </div>
        )}

        {!rows && loading && (
          <div role="status" className="space-y-4">
            <span className="sr-only">Loading virtual machines</span>
            <div className="h-32 rounded-xl bg-white/5 motion-safe:animate-pulse" />
            <div className="h-64 rounded-xl bg-white/5 motion-safe:animate-pulse" />
          </div>
        )}
        {rows && rows.length > 0 ? (
          <>
            <FleetSummary rows={rows} />
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="flex items-center gap-2 text-base font-semibold">Inventory
                  <span className="rounded-full border border-white/10 px-2 py-0.5 text-xs font-medium text-zinc-400">{rows.length}</span>
                </h2>
                <span className="text-xs tabular-nums text-zinc-400" role="status">
                  {loading ? 'Refreshing…' : `Last checked ${updated}`}
                </span>
              </div>
              <Inventory rows={rows} hosts={hosts} stale={failed} refresh={refresh} />
              <p className="text-xs leading-5 text-zinc-400">
                Estimates use the hourly rates of running, stopped and provisioning VMs over 30 days. Stopped VMs remain billable.
                {' '}<Link href="/dashboard/billing" className={`rounded-sm text-sky-300 hover:underline ${focus}`}>View billing</Link>
              </p>
            </div>
          </>
        ) : rows && !failed && (
          <div className="rounded-xl border border-white/10 bg-[#111215] px-6 py-16 text-center">
            <Server className="mx-auto mb-5 size-9 text-sky-400" strokeWidth={1.5} />
            <h2 className="text-xl font-semibold" style={headingFont}>Create your first virtual machine</h2>
            <p className="mx-auto mb-6 mt-2 max-w-md text-sm leading-6 text-zinc-400">Choose a region, operating system and size. Review the hourly rate before you deploy.</p>
            <Link href={VPS_PATH + '/new'} className={primary}>Choose a configuration<ChevronRight className="size-4" /></Link>
          </div>
        )}
      </div>
    </div>
  );
}

export default function VPSPage() {
  const { user } = useSession();
  if (!user) return <p role="alert" className="p-8 text-zinc-300">Sign in to view virtual machines.</p>;
  return <FleetPage key={user.id} owner={user.id} />;
}
