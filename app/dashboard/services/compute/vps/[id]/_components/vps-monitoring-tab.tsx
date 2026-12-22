'use client';

import { useEffect, useState } from 'react';
import { historyMonths } from '@/lib/services/compute/providers/linode/stats';
import type { MonthlyMetrics } from '@/lib/services/compute/providers/linode/metrics-history';
import {
  Download,
  Loader2,
  AlertTriangle,
  BarChart3,
  HardDrive,
  ArrowUpDown,
  RefreshCw,
} from 'lucide-react';
import { type ServerData, formatBytes } from './types';
import { type VMMetrics, type VMMetricsHistoryPoint } from '@/hooks/use-vm-metrics';

interface VpsMonitoringTabProps {
  server: ServerData;
  isRunning: boolean;
  metrics: VMMetrics | null;
  history: VMMetricsHistoryPoint[];
  loading: boolean;
  error: string | null;
  onRefetch: () => void;
}

function byteMetric(bytes: number | null | undefined, perSecond = true) {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '—';
  return formatBytes(Math.round(bytes)) + (perSecond ? '/s' : '');
}

function blocksWritten(value: number | null | undefined) {
  if (value == null || !Number.isFinite(value) || value < 0) return '—';
  return `${value.toLocaleString('en-US', { maximumSignificantDigits: 5 })} ${value === 1 ? 'block' : 'blocks'}`;
}

function sampleTime(seconds?: number) {
  if (!seconds || seconds < 0) return null;
  const date = new Date(seconds * 1000);
  if (!Number.isFinite(date.getTime())) return null;
  return date.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}


function operations(value?: number | null) {
  return value != null && value >= 0 && Number.isFinite(value)
    ? value.toLocaleString('en-US', { maximumSignificantDigits: 5 }) + ' IOPS' : '—';
}

type MonthlySample = MonthlyMetrics['samples'][number];
const series = [
  { key: 'cpu_total_percent', label: 'Aggregate CPU', color: '#22d3ee', unit: '%' },
  { key: 'net_in_bytes_per_second', label: 'Network in', color: '#a78bfa', unit: 'B/s' },
  { key: 'net_out_bytes_per_second', label: 'Network out', color: '#c084fc', unit: 'B/s' },
  { key: 'disk_blocks_written', label: 'Disk writes', color: '#34d399', unit: 'blocks' },
] as const;

const monitorSeries = [
  { key: 'cpu_percent', label: 'CPU usage', color: '#22d3ee', unit: '%' },
  series[1], series[2],
  { key: 'disk_iops', label: 'Disk I/O', color: '#34d399', unit: 'IOPS' },
] as const;
type Metric = typeof series[number] | typeof monitorSeries[number];

function utc(timestamp: number | string) {
  const date = typeof timestamp === 'string' ? new Date(timestamp) : new Date(Math.round(timestamp * 1000));
  return date.toISOString().replace('T', ' ').replace(/(\.000)?Z$/, ' UTC');
}

function downloadSamples(serverId: number, month: string, samples: MonthlySample[] | VMMetricsHistoryPoint[]) {
  const monitor = samples.length > 0 && 'disk_iops' in samples[0];
  const header = month && !monitor
    ? 'time_utc,cpu_total_percent,net_in_bytes_per_second,net_out_bytes_per_second,disk_blocks_written'
    : 'time_utc,cpu_percent,net_in_bytes_per_second,net_out_bytes_per_second,' + (monitor ? 'disk_iops' : 'disk_blocks_written');
  const rows = samples.map(sample => {
    const values = 'cpu_total_percent' in sample
      ? series.map(s => sample[s.key])
      : 'cpu_percent' in sample ? monitorSeries.map(s => sample[s.key])
      : [sample.cpu, sample.net_in, sample.net_out, monitor ? sample.disk_iops : sample.disk_read];
    return [new Date(Math.round(sample.time * 1000)).toISOString(), ...values].join(',');
  });
  const urlApi = URL;
  const url = urlApi.createObjectURL(new Blob([[header, ...rows].join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `server-${serverId}-metrics-${month || 'current'}.csv`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => urlApi.revokeObjectURL(url), 1000);
}

function ExportButton({ download }: { download: () => void }) {
  return (
    <button type="button" onClick={download}
      className="inline-flex items-center gap-2 rounded-md border border-white/10 px-3 py-2 text-xs text-white/75 hover:bg-white/5">
      <Download className="size-3.5" />Download CSV
    </button>
  );
}

function MetricChart({ metric, samples, gap }: { metric: Metric; samples: MonthlySample[]; gap: number }) {
  const first = samples[0].time;
  const span = samples[samples.length - 1].time - first;
  const reading = (sample: MonthlySample) =>
    metric.key in sample ? (sample as Record<string, number>)[metric.key] : NaN;
  let peak = 0;
  let sum = 0;
  for (const sample of samples) {
    peak = Math.max(peak, reading(sample));
    sum += reading(sample);
  }
  const label = (value: number) => {
    const number = (n: number) => n.toLocaleString('en-US', { maximumSignificantDigits: 4 });
    if (metric.unit === 'blocks') return blocksWritten(value);
    if (metric.unit === 'B/s' && value >= 1024) {
      const unit = value >= 1024 ** 3 ? 3 : value >= 1024 ** 2 ? 2 : 1;
      return `${number(value / 1024 ** unit)} ${['B', 'KB', 'MB', 'GB'][unit]}/s`;
    }
    return `${number(value)}${metric.unit === '%' ? '%' : ' ' + metric.unit}`;
  };
  // Use actual observation times. Break the line across missing intervals
  // instead of interpolating a rate through a shutdown or telemetry gap.
  const path = samples.map((sample, i) => {
    const start = !i || sample.time - samples[i - 1].time > gap;
    const x = span ? (sample.time - first) / span * 600 : 300;
    const y = 92 - (peak ? reading(sample) / peak * 87 : 0);
    return `${start ? 'M' : 'L'}${x.toFixed(2)} ${y.toFixed(2)}${start ? 'h0' : ''}`;
  }).join('');
  return (
    <div className="min-w-0 rounded-lg border border-white/[0.08] bg-[#111216] p-4">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="font-semibold text-white/75">{metric.label}</span>
        <span className="tabular-nums text-white/50">Peak {label(peak)}</span>
      </div>
      <p className="mt-2 text-lg font-semibold tabular-nums text-white">
        <span className="mr-2 text-xs font-normal text-white/60">Sample mean</span>{label(sum / samples.length)}
      </p>
      <svg role="img" aria-label={`${metric.label} history, ${samples.length} samples`}
        viewBox="0 0 600 100" preserveAspectRatio="none" className="mt-3 h-24 w-full overflow-visible">
        <path d="M0 5H600M0 48H600M0 92H600" stroke="rgba(255,255,255,.08)" vectorEffect="non-scaling-stroke" />
        <path d={path} fill="none" stroke={metric.color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
      </svg>
    </div>
  );
}

function MonthlyView({ id, month }: { id: number; month: string }) {
  const [revision, setRevision] = useState(0);
  const [report, setReport] = useState<MonthlyMetrics | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    async function read() {
      setError('');
      setReport(null);
      try {
        const response = await fetch(`/api/services/compute/vms/${id}/metrics-history?month=${month}`, {
          cache: 'no-store', signal: controller.signal,
        });
        const body = await response.json().catch(() => null);
        if (!response.ok || !body?.ok || body.data?.month !== month || !Array.isArray(body.data.samples)) {
          throw new Error(body?.error || 'Monthly metrics are unavailable.');
        }
        if (!controller.signal.aborted) setReport(body.data);
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Unable to load metrics.');
      }
    }
    void read();
    return () => controller.abort();
  }, [month, id, revision]);

  if (error || !report?.samples.length) {
    const pending = !error && !report;
    return (
      <div className="rounded-lg border border-white/[0.08] bg-[#111216] p-10 text-center text-sm text-white/65">
        {pending && <Loader2 className="mx-auto mb-3 size-5 animate-spin" />}
        <p role="status">{error || (pending ? 'Loading monthly metrics…' : 'No complete samples were recorded for this period.')}</p>
        {report && <p className="mt-2 text-xs">{utc(report.start)} to {utc(report.end_exclusive)} (exclusive)</p>}
        {!pending && <button type="button" onClick={() => setRevision(n => n + 1)} className="mt-3 text-[#6cc4ff]">Retry</button>}
      </div>
    );
  }

  const samples = report.samples;
  const intervals = samples.slice(1).map((s, i) => s.time - samples[i].time).sort((a, b) => a - b);
  const gap = (intervals[Math.floor((intervals.length - 1) / 2)] ?? 0) * 1.8;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h3 className="text-sm font-semibold text-white">Historical metrics · {samples.length.toLocaleString('en-US')} {samples.length === 1 ? 'sample' : 'samples'}</h3>
          <p className="text-xs text-white/55">Window from {utc(report.start)} to {utc(report.end_exclusive)} (exclusive)</p>
        </div>
        <ExportButton download={() => downloadSamples(id, month, samples)} />
      </div>
      <p className="text-xs leading-relaxed text-white/60">
        Each complete sample has equal weight. Missing intervals are excluded. {report.source === 'monitor'
          ? 'CPU usage is normalized across cores. Disk I/O is measured in operations per second.'
          : 'CPU usage is summed across cores, so 100% represents one fully used core.'}
      </p>
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {(report.source === 'monitor' ? monitorSeries : series).map(metric => <MetricChart key={metric.key} metric={metric} samples={samples} gap={gap} />)}
      </div>
      <div className="flex flex-wrap justify-between gap-2 text-xs tabular-nums text-white/55">
        <span>First sample · {utc(samples[0].time)}</span>
        <span>Last sample · {utc(samples[samples.length - 1].time)}</span>
      </div>
    </div>
  );
}

export function VpsMonitoringTab(props: VpsMonitoringTabProps) {
  if (props.server.provider !== 'linode') return <CurrentMetrics {...props} />;
  return <MonitoringPeriods key={props.server.id} {...props} />;
}

function MonitoringPeriods(props: VpsMonitoringTabProps) {
  const [selection, setSelection] = useState('');
  const months = historyMonths(props.server.created_at);
  const month = months.find(item => item.month === selection)?.month;
  const currentAvailable = !month && props.isRunning && !props.error && props.metrics?.status === 'running' && !!props.history.length;
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label className="flex flex-wrap items-center gap-2 text-xs text-white/65">
          Monitoring period
          <select value={month ?? ''} onChange={e => setSelection(e.target.value)}
            className="rounded-md border border-white/15 bg-[#111216] px-3 py-2 text-sm text-white">
            <option value="">Current</option>
            {months.map(item => <option key={item.month} value={item.month}>{item.month} · UTC</option>)}
          </select>
        </label>
        {currentAvailable && <ExportButton download={() => downloadSamples(props.server.id, '', props.history)} />}
      </div>
      {month ? <MonthlyView key={month} month={month} id={props.server.id} /> : <CurrentMetrics {...props} />}
    </div>
  );
}

function CurrentMetrics({
  server,
  isRunning,
  metrics: met,
  history: hist,
  loading,
  error,
  onRefetch,
}: VpsMonitoringTabProps) {
  if (!isRunning) {
    return (
      <div className="border border-white/[0.06] bg-[#111216] p-16 text-center">
        <BarChart3 className="mx-auto h-10 w-10 text-white/15 mb-4" />
        <p className="text-white/40 text-sm">Start the server to view metrics</p>
      </div>
    );
  }

  if (loading && !met && !error) {
    return (
      <div className="border border-white/[0.06] bg-[#111216] p-16 text-center">
        <Loader2 className="mx-auto h-8 w-8 text-white/20 animate-spin mb-4" />
        <p className="text-white/30 text-sm">Loading metrics…</p>
      </div>
    );
  }

  const isLinode = server.provider === 'linode';
  const latest = hist.at(-1);
  // A failed refresh leaves old values in the hook. The Linode adapter also
  // returns zero-filled metrics when the provider has no samples yet.
  if (error || !met || (isLinode && (!latest || met.status !== 'running'))) {
    return (
      <div className="border border-white/[0.06] bg-[#111216] p-16 text-center">
        <AlertTriangle className="mx-auto h-10 w-10 text-amber-400/50 mb-4" />
        <p role="status" className="text-white/60 text-sm mb-3">{error || (met?.sample_status === 'waiting'
          ? 'Waiting for the first five-minute sample. This view refreshes automatically.'
          : 'Metrics are temporarily unavailable.')}</p>
        {isLinode && (
          <p className="text-white/40 text-xs mb-3">Memory usage and uptime are not reported for this server type.</p>
        )}
        <button type="button" onClick={onRefetch} className="text-xs text-[#0095FF] hover:text-[#33adff] transition-colors">Retry</button>
      </div>
    );
  }

  // Proxmox current status reports byte counters. Its RRD history and
  // Linode network samples report rates. Linode disk_read is blocks written.
  const io = !isLinode && latest ? latest : met;
  const totals = !isLinode && !latest;
  const lastSample = sampleTime(latest?.time);

  const gauges = [
    { label: 'CPU', value: met.cpu, unit: '%', color: met.cpu > 80 ? '#ef4444' : met.cpu > 50 ? '#f59e0b' : '#06b6d4', unavailable: false },
    { label: 'Memory', value: met.mem_pct, unit: '%', color: met.mem_pct > 85 ? '#ef4444' : met.mem_pct > 60 ? '#f59e0b' : '#3b82f6', unavailable: isLinode },
  ];
  const iops = isLinode && 'disk_iops' in met;
  const ioCards = [
    { key: 'net_in' as const, label: 'Network In', format: byteMetric, icon: ArrowUpDown, color: '#8b5cf6' },
    { key: 'net_out' as const, label: 'Network Out', format: byteMetric, icon: ArrowUpDown, color: '#a855f7' },
    iops ? { key: 'disk_iops' as const, label: 'Disk I/O', format: operations, icon: HardDrive, color: '#34d399' } : {
      key: 'disk_read' as const, label: isLinode ? 'Disk writes' : 'Disk Read',
      format: isLinode ? blocksWritten : byteMetric, icon: HardDrive, color: '#34d399',
    },
    ...(isLinode ? [] : [
      { key: 'disk_write' as const, label: 'Disk Write', format: byteMetric, icon: HardDrive, color: '#2dd4bf' },
    ]),
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px] text-white/50 font-medium uppercase tracking-wider">
          {lastSample ? `Last history sample · ${lastSample}` : 'Server metrics'}
        </span>
        <button type="button" onClick={onRefetch} className="text-[11px] text-white/50 hover:text-white/80 transition-colors flex items-center gap-1.5">
          <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      {/* CPU & Memory Gauges */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {gauges.map((g) => {
          const r = 54;
          const circ = 2 * Math.PI * r;
          const offset = circ - (Math.min(g.value, 100) / 100) * circ;
          return (
            <div key={g.label} className="border border-white/[0.06] bg-[#111216] p-6 flex items-center gap-6">
              <div className="relative flex-shrink-0">
                <svg width="128" height="128" viewBox="0 0 128 128">
                  <circle cx="64" cy="64" r={r} fill="none" stroke="rgba(255,255,255,0.06)" strokeWidth="8" />
                  <circle
                    cx="64" cy="64" r={r} fill="none"
                    stroke={g.color} strokeWidth="8" strokeLinecap="round"
                    strokeDasharray={circ} strokeDashoffset={g.unavailable ? circ : offset}
                    transform="rotate(-90 64 64)"
                    style={{ transition: 'stroke-dashoffset 0.6s ease, stroke 0.3s ease' }}
                  />
                </svg>
                <div className="absolute inset-0 flex flex-col items-center justify-center">
                  <span className="text-2xl font-bold text-white tabular-nums">
                    {g.unavailable ? '—' : g.value.toFixed(1)}
                  </span>
                  {!g.unavailable && (
                    <span className="text-[10px] text-white/30 font-semibold uppercase">{g.unit}</span>
                  )}
                </div>
              </div>
              <div>
                <p className="text-sm font-semibold text-white mb-1">{g.label} Usage</p>
                {g.label === 'Memory' && (
                  g.unavailable ? (
                    <p className="text-xs text-white/30">
                      Not reported for this server type — check inside the server with{' '}
                      <span className="font-mono text-white/40">free -h</span>
                    </p>
                  ) : (
                    <p className="text-xs text-white/30">{formatBytes(met.mem_used)} / {formatBytes(met.mem_total)}</p>
                  )
                )}
                {g.label === 'CPU' && (
                  <p className="text-xs text-white/30">{server.cpu_cores} vCPU cores</p>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* I/O Cards */}
      <div className={`grid grid-cols-2 ${isLinode ? 'md:grid-cols-3' : 'md:grid-cols-4'} gap-3`}>
        {ioCards.map((c) => {
          const Icon = c.icon;
          return (
            <div key={c.key} className={`border border-white/[0.06] bg-[#111216] p-4 ${isLinode ? 'last:col-span-2 md:last:col-span-1' : ''}`}>
              <div className="flex items-center gap-2 mb-2">
                <Icon className="h-3.5 w-3.5" color={c.color} />
                <p className="text-[10px] font-semibold uppercase tracking-wider text-white/30">{c.label}{totals && ' total'}</p>
              </div>
              <p className="text-lg font-bold text-white tabular-nums">
                {totals ? byteMetric(io[c.key], false) : c.format(io[c.key])}
              </p>
            </div>
          );
        })}
      </div>

      {hist.length <= 1 && (
        <div className="border border-white/[0.06] bg-[#111216] p-6 text-center">
          <p className="text-white/40 text-sm">Charts require at least two usage samples.</p>
        </div>
      )}
      {hist.length > 1 && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-white/50">Usage history · {hist.length} samples</p>
            {sampleTime(hist[0].time) && lastSample && (
              <p className="text-xs tabular-nums text-white/55">{utc(hist[0].time)} to {utc(hist[hist.length - 1].time)}</p>
            )}
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {([
              { key: 'cpu' as const, label: 'CPU %', color: '#06b6d4', max: 100 },
              // Memory is never reported for Linode-backed servers, so its
              // series is a flat line at zero — drop it rather than draw a
              // chart that looks like real measured data.
              ...(isLinode
                ? []
                : [{ key: 'mem_pct' as const, label: 'Memory %', color: '#3b82f6', max: 100 }]),
              ...ioCards.map((card) => ({ ...card, max: null })),
            ]).map((chart) => {
              const values = hist.map(h => h[chart.key] ?? NaN);
              if (!values.some(v => Number.isFinite(v) && v >= 0)) return null;
              const lastValue = values[values.length - 1];
              const maxVal = chart.max ?? Math.max(...values.filter(Number.isFinite), 1);
              const w = 400;
              const h2 = 64;
              const start = hist[0].time;
              const span = Math.max(1, hist[hist.length - 1].time - start);
              const points = values.map((v, i) => {
                if (!Number.isFinite(v) || v < 0) return '';
                const x = (hist[i].time - start) / span * w;
                const y = h2 - (Math.min(v, maxVal) / maxVal) * (h2 - 4);
                const separated = !i || !Number.isFinite(values[i - 1]) || (isLinode && hist[i].time - hist[i - 1].time > 450);
                return (separated ? 'M' : 'L') + x + ',' + y + (separated ? 'h0' : '');
              }).join(' ');
              return (
                <div key={chart.key} className="border border-white/[0.06] bg-[#111216] p-4">
                  <div className="flex items-center justify-between mb-3">
                    <p className="text-[10px] font-semibold uppercase tracking-wider text-white/30">{chart.label}</p>
                    <p className="text-xs font-bold text-white tabular-nums">
                      {'format' in chart ? chart.format(lastValue) : `${lastValue.toFixed(1)}%`}
                    </p>
                  </div>
                  <svg viewBox={`0 0 ${w} ${h2}`} className="w-full" preserveAspectRatio="none" style={{ height: 64 }}>
                    <path d={points} fill="none" stroke={chart.color} strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
                  </svg>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* System Info */}
      <div className="border border-white/[0.06] bg-[#111216] p-5">
        <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-white/30 mb-3">System Status</p>
        <div className="grid grid-cols-2 gap-4">
          <div>
            <p className="text-[10px] text-white/25 uppercase tracking-wider mb-1">Status</p>
            <p className="text-sm font-semibold text-white capitalize">{met.status}</p>
          </div>
          <div>
            <p className="text-[10px] text-white/25 uppercase tracking-wider mb-1">Uptime</p>
            <p className="text-sm font-semibold text-white tabular-nums">
              {/* Linode does not expose uptime — a hard "0h 0m" on a server
                  that has been up for days is worse than saying nothing. */}
              {isLinode || !Number.isFinite(met.uptime) || met.uptime <= 0 ? (
                <span className="text-white/40">Not reported</span>
              ) : met.uptime < 60 ? (
                'Less than a minute'
              ) : (
                <>
                  {met.uptime >= 86400 ? `${Math.floor(met.uptime / 86400)}d ` : ''}
                  {Math.floor((met.uptime % 86400) / 3600)}h {Math.floor((met.uptime % 3600) / 60)}m
                </>
              )}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
