import { CircleDollarSign, Cpu, HardDrive, Server } from 'lucide-react';
import { estimateLabel, formatRam, rateLabel, rowStatus, summary, type FleetRow } from './fleet';

export const focus = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400';
export const heading = 'text-[28px] sm:text-[32px] font-semibold tracking-[-0.035em] leading-tight';
export const headingFont = { fontFamily: 'var(--font-nunito), system-ui, sans-serif' };
export const primary = `inline-flex items-center justify-center gap-2 h-10 rounded-lg bg-sky-400 px-4 text-sm font-semibold text-slate-950 transition hover:bg-sky-300 ${focus}`;
export const secondary = `inline-flex items-center justify-center gap-2 h-10 rounded-lg border border-white/15 bg-[#151619] px-3.5 text-sm font-medium text-zinc-200 transition hover:border-white/25 hover:bg-white/10 disabled:opacity-60 ${focus}`;

export function StateBadge({ value }: { value: string | null }) {
  const { color, dot, label } = rowStatus(value);
  return (
    <span className={`inline-flex items-center gap-1.5 text-[13px] font-medium ${color}`}>
      <span className={`size-1.5 shrink-0 rounded-full ${dot}`} aria-hidden />
      {label}
    </span>
  );
}

export function FleetSummary({ rows }: { rows: FleetRow[] }) {
  const totals = summary(rows);
  const metrics = [
    { icon: Server, label: 'Virtual machines', value: rows.length, sub: `${totals.running} running · ${totals.stopped} stopped` },
    { icon: Cpu, label: 'Allocated vCPUs', value: totals.cores ?? '—', sub: totals.ram === null ? 'Memory unavailable' : `${formatRam(totals.ram)} RAM` },
    { icon: HardDrive, label: 'Local storage', value: totals.storage === null ? '—' : `${totals.storage.toLocaleString('en-US')} GB`, sub: 'Allocated disk space' },
    { icon: CircleDollarSign, label: 'Hourly estimate', value: totals.hourly === null ? '—' : rateLabel(totals.hourly),
      sub: totals.hourly === null ? 'Incomplete rate data' : `${estimateLabel(totals.hourly)} per 30 days` },
  ];
  return (
    <dl aria-label="Fleet totals" className="grid grid-cols-2 overflow-hidden rounded-xl border border-white/10 bg-[#111215] @3xl:grid-cols-4">
      {metrics.map(({ icon: Icon, label, value, sub }) => (
        <div key={label} className="min-w-0 p-4 odd:border-r border-white/10 [&:nth-child(-n+2)]:border-b @3xl:[&:nth-child(-n+2)]:border-b-0 @3xl:not-last:border-r @4xl:px-5">
          <dt className="flex items-center gap-2 text-xs font-medium text-zinc-400">
            <Icon className="size-4 shrink-0 text-zinc-500" aria-hidden />{label}
          </dt>
          <dd className="mt-2 break-words text-xl font-semibold tabular-nums tracking-tight text-zinc-50 @2xl:text-2xl" style={headingFont}>{value}</dd>
          <dd className="mt-1 text-xs leading-5 text-zinc-400">{sub}</dd>
        </div>
      ))}
    </dl>
  );
}
