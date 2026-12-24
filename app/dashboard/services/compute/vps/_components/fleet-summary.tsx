import { estimateLabel, formatRam, rateLabel, rowStatus, summary, type FleetRow } from './fleet';

export const focus = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400';
export const heading = 'text-[30px] sm:text-[36px] font-semibold tracking-[-0.025em] leading-[1.05]';
export const headingFont = { fontFamily: 'var(--font-nunito), system-ui, sans-serif' };
export const primary = 'vm-command vm-command-primary';
export const secondary = 'vm-command';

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
    { label: 'Machines', value: rows.length, sub: `${totals.running} running · ${totals.stopped} stopped` },
    { label: 'Allocated vCPUs', value: totals.cores ?? '—', sub: totals.ram === null ? 'Memory unavailable' : `${formatRam(totals.ram)} RAM` },
    { label: 'Local storage', value: totals.storage === null ? '—' : `${totals.storage.toLocaleString('en-US')} GB`, sub: 'Allocated disk space' },
    { label: 'Hourly estimate', value: totals.hourly === null ? '—' : rateLabel(totals.hourly),
      sub: totals.hourly === null ? 'Incomplete rate data' : `${estimateLabel(totals.hourly)} per 30 days` },
  ];
  return (
    <dl aria-label="Fleet totals" className="vm-metrics">
      {metrics.map(({ label, value, sub }) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd className="vm-figure">{value}</dd>
          <dd className="text-xs leading-5 text-zinc-400">{sub}</dd>
        </div>
      ))}
    </dl>
  );
}
