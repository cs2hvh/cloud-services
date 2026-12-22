'use client';

import type { VMMetrics, VMMetricsHistoryPoint } from '@/hooks/use-vm-metrics';
import { HOURS_IN_MONTH } from '@/lib/pricing/hours';
import { type ServerData, formatBytes } from './types';

const SERIF_STYLE: React.CSSProperties = {
  fontFamily: 'var(--font-nunito), system-ui, sans-serif',
};
const MONO = 'font-[var(--font-geist-mono),ui-monospace,monospace]';
const ACCENT = '#0095FF';

interface VpsStatsRowProps {
  server: ServerData;
  isRunning: boolean;
  vmMetrics: VMMetrics | null;
  history?: VMMetricsHistoryPoint[];
  memGB: number;
  monthlyCost: number;
}

interface Stat {
  label: string;
  value: string;
  unit?: string;
  sub: { left: string; right?: string };
  /** Sparkline bars (height 0-100). Optional. */
  spark?: number[];
  /** Single horizontal bar fill 0-100. Optional. */
  bar?: number;
  warn?: boolean;
  live?: boolean;
}

function sparkline(history: VMMetricsHistoryPoint[], field: 'cpu' | 'net_out' | 'disk_read' | 'disk_iops') {
  const samples = history.slice(-15).map((point) => point[field] ?? NaN);
  if (samples.length < 2 || samples.some((n) => !Number.isFinite(n) || n < 0)) return;
  // CPU has a fixed percent scale. Traffic and I/O use the observed peak.
  const scale = field === 'cpu' ? 100 : Math.max(...samples);
  if (scale === 0) return;
  return samples.map((n) => Math.min(100, (n / scale) * 100));
}

function byteValue(bytes: number | null, perSecond = false) {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return { value: '—' };
  const [value, unit] = formatBytes(Math.round(bytes)).split(' ');
  return { value, unit: perSecond ? `${unit}/s` : unit };
}

export function VpsStatsRow({
  server,
  isRunning,
  vmMetrics: metrics,
  history = [],
  memGB,
  monthlyCost,
}: VpsStatsRowProps) {
  const isLinode = server.provider === 'linode';
  const latest = history.at(-1);
  // The Linode adapter fills missing stats with zeros. With no samples,
  // show known allocations instead of implying that the server is idle.
  const showMetrics = isRunning && metrics && (!isLinode || (metrics.status === 'running' && !!latest));

  const iops = isLinode && metrics && 'disk_iops' in metrics;
  const stats: Stat[] = showMetrics
    ? [
        {
          label: 'CPU',
          value: metrics.cpu.toFixed(1),
          unit: '%',
          spark: sparkline(history, 'cpu'),
          sub: { left: `${server.cpu_cores} vCPU allocated` },
          warn: metrics.cpu > 80,
          live: !isLinode,
        },
        // Linode-backed servers never report memory usage. Showing "0 B of
        // 2.0 GB — 0%" on a working server is actively misleading, so surface
        // the allocation (which we do know) and say the usage isn't measured.
        isLinode
          ? {
              label: 'Memory',
              ...byteValue(metrics.mem_total || server.memory_mb * 1024 * 1024),
              sub: { left: 'Allocated · usage not reported' },
              live: false,
            }
          : {
              label: 'Memory',
              ...byteValue(metrics.mem_used),
              bar: metrics.mem_pct,
              sub: { left: `of ${formatBytes(metrics.mem_total)}`, right: `${metrics.mem_pct.toFixed(0)}%` },
              warn: metrics.mem_pct > 85,
              live: true,
            },
        {
          label: 'Network',
          // Proxmox status counters are cumulative. Only its RRD samples
          // are rates. Linode's adapter already converts traffic to bytes/s.
          ...byteValue(!isLinode && latest ? latest.net_out : metrics.net_out, !!latest),
          spark: sparkline(history, 'net_out'),
          sub: { left: latest ? 'Outbound' : 'Outbound total' },
        },
        {
          label: isLinode && !iops ? 'Disk writes' : 'Disk I/O',
          ...(isLinode
            ? iops ? { value: metrics.disk_iops?.toLocaleString('en-US', { maximumSignificantDigits: 5 }) ?? '—', unit: 'IOPS' }
              : { value: metrics.disk_read?.toLocaleString('en-US') ?? '—', unit: 'blocks' }
            : byteValue(latest ? latest.disk_read : metrics.disk_read, !!latest)),
          spark: sparkline(history, iops ? 'disk_iops' : 'disk_read'),
          sub: { left: isLinode ? 'Latest sample' : latest ? 'Read' : 'Read total' },
        },
      ]
    : [
        {
          label: 'vCPU',
          value: String(server.cpu_cores),
          sub: { left: isRunning ? 'Allocated · usage unavailable' : 'Allocated cores' },
        },
        {
          label: 'Memory',
          value: String(memGB),
          unit: ' GB',
          sub: { left: 'Provisioned RAM' },
        },
        {
          label: 'Storage',
          value: String(server.disk_gb),
          unit: ' GB',
          sub: { left: 'Allocated disk' },
        },
        {
          label: 'Monthly',
          value: `$${monthlyCost.toFixed(2)}`,
          sub: { left: `Estimate for ${HOURS_IN_MONTH} hours` },
        },
      ];

  return (
    <div className="vm-metrics mt-2 mb-7">
      {stats.map((s) => (
        <div
          key={s.label}
          className="relative flex flex-col justify-between gap-2.5"
        >
          {/* Top: label + Live pill */}
          <div className="flex items-center justify-between">
            <span className={`${MONO} text-[10.5px] uppercase tracking-[0.12em] text-white/60`}>
              {s.label}
            </span>
            {s.live && (
              <span className={`${MONO} inline-flex items-center gap-1.5 text-[9.5px] uppercase tracking-[0.12em] font-semibold text-emerald-300`}>
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" style={{ boxShadow: '0 0 6px #4ade80' }} />
                Live
              </span>
            )}
          </div>

          {/* Big value */}
          <div className="flex min-w-0 flex-wrap items-baseline">
            <span
              style={SERIF_STYLE}
              className={`break-all text-[23px] sm:text-[30px] leading-none font-semibold tabular-nums tracking-[-0.035em] ${
                s.warn ? 'text-amber-300' : 'text-white'
              }`}
            >
              {s.value}
            </span>
            {s.unit && (
              <span className={`${MONO} ml-1 text-[12px] text-white/45`}>{s.unit}</span>
            )}
          </div>

          {/* Sparkline bars or single bar */}
          {s.spark && s.spark.length > 0 && String(s.value).length <= 6 && (
            <div className="hidden @[1080px]:flex absolute top-6 right-6 h-9 w-[24%] items-end gap-[2px]" aria-hidden="true">
              {s.spark.map((h, i) => (
                <div
                  key={i}
                  className="flex-1"
                  style={{
                    height: `${h}%`,
                    background: 'rgba(0,149,255,0.09)',
                    borderTop: h > 0 ? `1.5px solid ${ACCENT}` : undefined,
                  }}
                />
              ))}
            </div>
          )}
          {typeof s.bar === 'number' && (
            <div className="h-[3px] overflow-hidden bg-white/[0.06] rounded-[2px]">
              <div
                className="h-full rounded-[2px] transition-all duration-500"
                style={{
                  width: `${Math.min(s.bar, 100)}%`,
                  background: s.warn ? '#fbbf24' : ACCENT,
                  boxShadow: s.warn ? 'none' : `0 0 8px rgba(0,149,255,0.4)`,
                }}
              />
            </div>
          )}

          {/* Sub line */}
          <div className={`${MONO} flex items-center justify-between text-[11px] text-white/55`}>
            <span>{s.sub.left}</span>
            {s.sub.right && <span className="text-white/75">{s.sub.right}</span>}
          </div>
        </div>
      ))}
    </div>
  );
}
