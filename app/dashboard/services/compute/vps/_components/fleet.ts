import type { SupabaseClient } from '@supabase/supabase-js';
import { HOURS_IN_MONTH } from '@/lib/pricing/hours';
import { formatPlanSlug } from '@/lib/pricing/plan-display';

export const VPS_PATH = '/dashboard/services/compute/vps';

// The list needs only a few fields from the provisioning metadata.
const COLUMNS = 'id,name,ip,os,cpu_cores,memory_mb,disk_gb,status,hourly_cost,created_at,location,plan_slug,tier,provider,' +
  'region_label:details->linode->>region_label,backups:details->linode->>backups_enabled,' +
  'progress:details->provisioning->>progress,stage:details->provisioning->>stage';

export interface FleetRow {
  id: number;
  name: string;
  ip: string | null;
  os: string | null;
  cpu_cores: number | null;
  memory_mb: number | null;
  disk_gb: number | null;
  status: string | null;
  hourly_cost: number | string | null;
  created_at: string;
  location: string | null;
  plan_slug: string | null;
  tier: string | null;
  provider: string | null;
  region_label: string | null;
  backups: string | null;
  progress: string | null;
  stage: string | null;
}

export interface HostRegion {
  id: string;
  display_region: string | null;
  region: string | null;
}

export type RegionDirectory = Map<string, HostRegion>;

export async function loadFleet(client: SupabaseClient, owner: string): Promise<FleetRow[]> {
  const rows: FleetRow[] = [];
  let cursor: number | undefined;
  // Seek by primary key so a concurrent deployment cannot shift page offsets.
  // The server can impose a smaller page size than the one requested.
  for (;;) {
    let query = client.from('servers').select(COLUMNS, { count: 'exact' })
      .eq('owner_id', owner)
      .or('status.is.null,status.not.in.(destroyed,deleted,terminated)')
      .order('id', { ascending: false }).limit(500);
    if (cursor !== undefined) query = query.lt('id', cursor);
    const { data, error, count } = await query.returns<FleetRow[]>();
    if (error || !data) throw new Error('Fleet read failed');
    rows.push(...data);
    if (count === data.length || (!data.length && count == null)) return rows;
    const next = data.at(-1)?.id;
    if (!next || (cursor !== undefined && next >= cursor)) throw new Error('Incomplete fleet response');
    cursor = next;
  }
}

export const statuses = {
  running: { label: 'Running', color: 'text-emerald-300', dot: 'bg-emerald-400' },
  stopped: { label: 'Stopped', color: 'text-zinc-300', dot: 'bg-zinc-400' },
  provisioning: { label: 'Provisioning', color: 'text-sky-300', dot: 'bg-sky-400' },
  suspended: { label: 'Suspended', color: 'text-amber-300', dot: 'bg-amber-400' },
  failed: { label: 'Failed', color: 'text-rose-300', dot: 'bg-rose-400' },
  error: { label: 'Error', color: 'text-rose-300', dot: 'bg-rose-400' },
};

export function rowStatus(status: string | null) {
  if (status && Object.hasOwn(statuses, status)) return statuses[status as keyof typeof statuses];
  const label = status?.trim().replace(/[_-]+/g, ' ') || 'Unknown';
  return { label: label[0].toUpperCase() + label.slice(1), color: 'text-zinc-300', dot: 'bg-zinc-500' };
}

export function regionName(row: FleetRow, hosts: RegionDirectory): string {
  if (row.region_label) return row.region_label;
  if (row.provider === 'linode') return row.location || 'Unavailable';
  const host = row.location ? hosts.get(row.location) : null;
  return host?.display_region || host?.region || 'Unavailable';
}

export function hourlyRate(row: FleetRow): number | null {
  const value = row.hourly_cost;
  if (value == null || String(value).trim() === '') return null;
  const rate = Number(value);
  return Number.isFinite(rate) && rate >= 0 ? rate : null;
}

export function formatRam(mb: number | null) {
  if (mb === null) return '—';
  return mb < 1024 && mb > 0 ? `${mb} MB` : `${Number((mb / 1024).toFixed(2))} GB`;
}

const rateFormatter = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 5 });
const monthFormatter = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

export function rateLabel(rate: number | null) {
  return rate === null ? 'Unavailable' : rateFormatter.format(rate);
}

export function estimateLabel(rate: number | null) {
  return rate === null ? 'Unavailable' : monthFormatter.format(rate * HOURS_IN_MONTH);
}

export function summary(rows: FleetRow[]) {
  const allocated = rows.filter(row => ['running', 'stopped', 'provisioning', 'active'].includes(row.status ?? ''));
  function total(read: (row: FleetRow) => number | null) {
    let sum = 0;
    for (const row of allocated) {
      const n = read(row);
      if (n == null || !Number.isFinite(n)) return null;
      sum += n;
    }
    return sum;
  }
  return {
    running: rows.filter(r => r.status === 'running').length,
    stopped: rows.filter(r => r.status === 'stopped').length,
    cores: total(r => r.cpu_cores),
    ram: total(r => r.memory_mb),
    storage: total(r => r.disk_gb),
    hourly: total(hourlyRate),
  };
}

export const sortOptions = {
  newest: 'Newest first',
  oldest: 'Oldest first',
  name: 'Name A–Z',
  region: 'Region A–Z',
  high: 'Highest rate',
  low: 'Lowest rate',
};

/** Export the filtered inventory across all pages, excluding internal IDs. */
export function inventoryCsv(rows: FleetRow[], hosts: RegionDirectory) {
  function field(value: string | number | null) {
    const text = String(value ?? '');
    // Keep customer labels as literal text in spreadsheet applications.
    const safe = /^\s*[=+@-]/.test(text) ? "'" + text : text;
    return '"' + safe.replace(/"/g, '""') + '"';
  }
  const columns = ['VM ID', 'Name', 'Status', 'Region', 'IPv4', 'Operating system', 'Plan', 'vCPU',
    'Memory MB', 'Disk GB', 'Backups enabled', 'Hourly rate USD', 'Created'];
  const values = rows.map(row => [
    row.id, row.name, rowStatus(row.status).label, regionName(row, hosts), row.ip,
    row.os, formatPlanSlug(row.plan_slug), row.cpu_cores, row.memory_mb, row.disk_gb,
    row.backups, hourlyRate(row), row.created_at,
  ]);
  return [columns, ...values].map(record => record.map(field).join(',')).join('\r\n');
}

export type Sort = keyof typeof sortOptions;
export const emptyFilters = { text: '', status: '', region: '', backups: '' };
export type Filters = typeof emptyFilters;

function compare(a: string, b: string) {
  return a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' });
}

export function visibleRows(rows: FleetRow[], hosts: RegionDirectory, filters: Filters, sort: Sort) {
  const terms = filters.text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter(row => {
    if (filters.status && (row.status || 'unknown') !== filters.status) return false;
    if (filters.region && regionName(row, hosts) !== filters.region) return false;
    if (filters.backups && (row.backups ?? 'unknown') !== filters.backups) return false;
    if (!terms.length) return true;
    const searchable = [row.name, row.ip, row.os, formatPlanSlug(row.plan_slug), row.tier, row.id,
      regionName(row, hosts), row.provider === 'linode' && row.location].filter(Boolean).join(' ').toLowerCase();
    return terms.every(term => searchable.includes(term));
  }).sort((a, b) => {
    const byId = b.id - a.id;
    switch (sort) {
      case 'name': return compare(a.name, b.name) || byId;
      case 'region': return compare(regionName(a, hosts), regionName(b, hosts)) || byId;
      case 'oldest': return Date.parse(a.created_at) - Date.parse(b.created_at) || -byId;
      case 'newest': return Date.parse(b.created_at) - Date.parse(a.created_at) || byId;
      case 'high':
      case 'low': {
        const left = hourlyRate(a);
        const right = hourlyRate(b);
        if (left === null || right === null) return Number(left === null) - Number(right === null) || byId;
        return (sort === 'low' ? left - right : right - left) || byId;
      }
    }
  });
}
