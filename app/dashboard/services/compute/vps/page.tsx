'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { AlertTriangle, ChevronDown, ChevronLeft, ChevronRight, Download, Plus, RefreshCw, Search, Server, X } from 'lucide-react';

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
    const reads = sequence;
    return () => {
      // Invalidate whichever read is in flight at unmount, including manual refreshes.
      reads.current++;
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
    <label className="relative block min-w-0">
      <select aria-label={label} value={value} onChange={event => onChange(event.target.value)}
        className={`flex h-9 w-full cursor-pointer items-center appearance-none truncate rounded-md border border-white/10 bg-[#17181b] pl-3 pr-8 text-[13px] text-zinc-200 [color-scheme:dark] hover:border-zinc-600 ${focus}`}>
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
  const counts = new Map<string, number>();
  for (const row of rows) {
    const key = row.status || 'unknown';
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const statuses = new Set(counts.keys());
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
    <section aria-label="Server inventory" className="min-w-0">
      <div className="mb-3 flex flex-wrap items-center gap-2 border border-white/[.075] bg-[#111216] p-1.5">
        <div role="group" aria-label="Filter by status" className="hidden max-w-full min-w-0 flex-wrap items-center gap-1 @xl:flex">
          {['', ...[...statuses].sort()].map(value => {
            const status = rowStatus(value);
            const selected = filters.status === value;
            const name = value ? status.label : 'All';
            const count = value ? counts.get(value) ?? 0 : rows.length;
            return (
              <button type="button" key={value} aria-label={`${name} ${count}`} aria-pressed={selected} onClick={() => update({ status: value })}
                className={`inline-flex h-9 shrink-0 items-center gap-2 px-3 text-[12px] font-medium transition-colors ${selected
                  ? 'bg-[#ededee] text-[#08090b]' : 'text-white/65 hover:bg-white/[.05] hover:text-white'}`}>
                {value && <span aria-hidden className={`size-1.5 rounded-full ${status.dot}`} />}
                {name}
                <span className="font-mono text-[10px] tabular-nums opacity-65">{count}</span>
              </button>
            );
          })}
        </div>
        <label className="flex h-9 min-w-[200px] flex-1 items-center gap-2 @xl:border-l border-white/10 px-2 focus-within:border-sky-400">
          <Search aria-hidden className="size-3.5 shrink-0 text-zinc-500" />
          <input ref={input} type="search" aria-label="Search virtual machines" autoComplete="off"
            placeholder="Search by name, IP, OS or plan"
            className="min-w-0 flex-1 bg-transparent text-[13px] text-zinc-100 outline-none placeholder:text-zinc-500"
            value={filters.text} onChange={event => update({ text: event.target.value })} />
          {!filters.text && <kbd aria-hidden className="hidden rounded-sm border border-white/15 px-1.5 text-xs text-zinc-400 sm:inline">/</kbd>}
        </label>
        <div className="grid w-full grid-cols-2 gap-1.5 @xl:grid-cols-3 @6xl:w-auto">
          <div className="min-w-0 @xl:hidden">
            <Select label="Status" value={filters.status} onChange={status => update({ status })}
              options={{ '': 'All statuses', ...Object.fromEntries([...statuses].sort().map(status => [status, rowStatus(status).label])) }} />
          </div>
          <Select label="Region" value={filters.region} onChange={region => update({ region })}
            options={{ '': 'All regions', ...Object.fromEntries([...regions].sort().map(r => [r, r])) }} />
          <Select label="Backup status" value={filters.backups} onChange={backups => update({ backups })}
            options={{ '': 'All backups', true: 'Backups on', false: 'Backups off', unknown: 'Unreported' }} />
          <Select label="Sort machines" value={sort} onChange={next => { setSort(next as Sort); setPage(0); }} options={sortOptions} />
        </div>
      </div>
      {active && (
        <div className="flex items-center justify-between gap-2 pb-3 text-xs text-zinc-400">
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
        <nav aria-label="Inventory pages" className="flex flex-wrap items-center justify-between gap-3 py-3 text-xs text-zinc-400">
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
            <button type="button" className={`${secondary} !size-9 !min-h-9 !px-0 disabled:!opacity-30`} aria-label="Previous page"
              onClick={() => setPage(current - 1)} disabled={!current}><ChevronLeft className="size-4" /></button>
            <button type="button" className={`${secondary} !size-9 !min-h-9 !px-0 disabled:!opacity-30`} aria-label="Next page"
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
    <div className="vm-page">
      <div className="@container min-w-0 space-y-7">
        <header>
          <Link href="/dashboard/services/compute" className={`vm-caption mb-4 inline-flex items-center gap-1 hover:text-sky-300 ${focus}`}>
            <ChevronLeft className="size-3.5" />Compute
          </Link>
          <div className="flex flex-wrap items-center justify-between gap-4">
            <h1 className={heading} style={headingFont}>Virtual <span className="font-normal text-[#0095ff]">machines</span></h1>
            <div className="vm-fleet-actions flex flex-wrap items-center gap-2">
              <button type="button" className={secondary + ' !w-10 !px-0'} onClick={refresh} disabled={loading} aria-label="Refresh machines" title="Refresh machines">
                <RefreshCw className={`size-4 ${loading ? 'animate-spin' : ''}`} />
              </button>
              <FleetTools rows={rows ?? []} owner={owner} disabled={failed || loading} refresh={refresh} />
              <Link href="/dashboard/services/compute/images" className={secondary}>Images</Link>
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
                <h2 className="vm-section-title">Server inventory</h2>
                <span className="vm-caption tabular-nums" role="status">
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
          <div className="vm-panel px-6 py-16 text-center">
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
