'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Activity, Copy, Loader2, MoreHorizontal, Network, Power, PowerOff, RotateCw, Settings, Terminal, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { useConfirm } from '@/components/ui/confirm';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { RegionFlag } from '@/components/ui/region-flag';
import { OsImg } from '@/components/dashboard/compute/vps/os-icons';
import { copyToClipboard } from '@/lib/utils/safe-clipboard';
import { formatPlanSlug } from '@/lib/pricing/plan-display';
import { VPS_PATH, estimateLabel, formatRam, hourlyRate, rateLabel, regionName, type FleetRow, type RegionDirectory } from './fleet';
import { StateBadge, focus } from './fleet-summary';

type Action = 'start' | 'stop' | 'reboot' | 'delete';
const actionName = { start: 'Start', stop: 'Shut down', reboot: 'Reboot', delete: 'Delete' };
const columns = '@4xl:grid-cols-[minmax(0,1.7fr)_minmax(0,.85fr)_minmax(0,1fr)_minmax(0,1.15fr)_minmax(0,.9fr)_2.25rem]';

function Actions({ row, refresh, stale }: { row: FleetRow; refresh: () => void; stale: boolean }) {
  const [busy, setBusy] = useState(false);
  const confirm = useConfirm();
  const path = VPS_PATH + '/' + row.id;
  const enabled = !stale && !busy;
  const running = row.status === 'running';

  async function run(action: Action) {
    if (!enabled) return;
    const deleting = action === 'delete';
    if (deleting && !(await confirm({
      title: `Delete “${row.name}”?`,
      description: 'This permanently removes the virtual machine and its local disks. Save any data you need before deleting.',
      danger: true,
      confirmText: 'Delete VM',
    }))) return;
    setBusy(true);
    try {
      const response = deleting
        ? await fetch('/api/services/compute/vms/' + row.id, { method: 'DELETE' })
        : await fetch('/api/services/compute/vms/power', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ serverId: row.id, action }),
          });
      const result = await response.json();
      if (!response.ok || !result.ok) throw new Error();
      if (result.cleanupPending) toast.warning(`${row.name} removed. Billing cleanup is pending.`);
      else if (result.pending || response.status === 202) toast.info(`${actionName[action]} requested for ${row.name}. Awaiting confirmation.`);
      else toast.success(deleting ? `${row.name} deleted` : `${actionName[action]} request accepted for ${row.name}`);
    } catch {
      toast.error(`Could not confirm the request for ${row.name}. Check the machine status before retrying.`);
    } finally {
      setBusy(false);
      refresh();
    }
  }

  const shortcuts = [
    ...(running ? [{ label: 'Console', icon: Terminal, tab: 'console' }] : []),
    { label: 'Monitoring', icon: Activity, tab: 'monitoring' },
    { label: 'Networking', icon: Network, tab: 'networking' },
    { label: 'Settings', icon: Settings, tab: 'settings' },
  ];
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" data-server-menu={row.id} disabled={busy} aria-label={`Actions for ${row.name}`}
          className={`flex size-9 items-center justify-center rounded-lg text-zinc-400 hover:bg-white/10 hover:text-white data-[state=open]:bg-white/10 ${focus}`}>
          {busy ? <Loader2 className="size-4 animate-spin" /> : <MoreHorizontal className="size-5" />}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48 rounded-lg border-white/10 bg-[#18191d] text-zinc-100">
        {shortcuts.map(({ label, icon: Icon, tab }) => (
          <DropdownMenuItem key={tab} asChild>
            <Link href={`${path}#${tab}`}><Icon />{label}</Link>
          </DropdownMenuItem>
        ))}
        {(running || row.status === 'stopped') && <DropdownMenuSeparator />}
        {running && <>
          <DropdownMenuItem disabled={!enabled} onSelect={() => void run('reboot')}><RotateCw />Reboot</DropdownMenuItem>
          <DropdownMenuItem disabled={!enabled} onSelect={() => void run('stop')}><PowerOff />Shut down</DropdownMenuItem>
        </>}
        {row.status === 'stopped' && (
          <DropdownMenuItem disabled={!enabled} onSelect={() => void run('start')}><Power />Start</DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled={!enabled || row.status === 'provisioning'} variant="destructive"
          onSelect={() => void run('delete')}><Trash2 />Delete</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Address({ address }: { address: string | null }) {
  if (!address) return <span className="text-zinc-500">Unassigned</span>;
  return (
    <button type="button" title="Copy IPv4" aria-label={`Copy IP address ${address}`}
      className={`inline-flex max-w-full items-center gap-1.5 rounded text-zinc-300 hover:text-sky-300 ${focus}`}
      onClick={async () => {
        if (await copyToClipboard(address)) toast.success('IP address copied');
        else toast.error('Could not copy the address');
      }}>
      <span className="break-all font-mono text-xs">{address}</span>
      <Copy className="size-3.5 shrink-0 text-zinc-500" />
    </button>
  );
}

export function FleetRows({ rows, hosts, refresh, stale }: {
  rows: FleetRow[]; hosts: RegionDirectory; refresh: () => void; stale: boolean;
}) {
  return (
    <>
      <div aria-hidden className={`hidden @4xl:grid ${columns} items-center gap-4 border-y border-white/10 bg-white/[.025] px-5 py-3 text-xs font-medium text-zinc-400`}>
        <span>Machine</span><span>Status</span><span>Region</span><span>IP address</span>
        <span className="text-right">Hourly rate</span>
      </div>
      <ul aria-label="Virtual machines" className="divide-y divide-white/[.08] border-t border-white/10 @4xl:border-t-0">
        {rows.map(row => {
          const path = VPS_PATH + '/' + row.id;
          const region = regionName(row, hosts);
          const rate = hourlyRate(row);
          const plan = formatPlanSlug(row.plan_slug);
          const progress = row.progress !== null ? Number(row.progress) : NaN;
          return (
            <li key={row.id} className={`relative grid grid-cols-2 ${columns} items-center gap-x-4 gap-y-3 p-4 @4xl:px-5 transition-colors hover:bg-white/[.025] focus-within:bg-white/[.025]`}>
              <div className="col-span-2 flex min-w-0 items-center gap-3 pr-10 @4xl:col-span-1 @4xl:pr-0">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-white/10 bg-[#1b1c20]">
                  <OsImg name={row.os || ''} size={19} />
                </span>
                <div className="min-w-0">
                  <Link href={path} title={row.name}
                    className={`block truncate rounded-sm text-sm font-semibold text-zinc-100 hover:text-sky-300 ${focus}`}>
                    {row.name}
                  </Link>
                  <p className="mt-1 truncate text-xs text-zinc-400" title={[row.os, plan].filter(Boolean).join(' · ')}>
                    {row.cpu_cores ?? '—'} vCPU · {formatRam(row.memory_mb)} · {row.disk_gb ?? '—'} GB disk
                  </p>
                  <p className="mt-1 truncate text-xs text-zinc-400">
                    {[row.os, row.tier === 'dedicated' ? 'Dedicated' : null, row.backups === 'true' ? 'Backups on' : null].filter(Boolean).join(' · ')}
                  </p>
                </div>
              </div>
              <div className="min-w-0">
                <StateBadge value={row.status} />
                {row.status === 'provisioning' && Number.isFinite(progress) && progress >= 0 && progress <= 100 && (
                  <progress aria-label="Operation progress" className="mt-1 block h-1 w-full max-w-24 accent-sky-400" value={progress} max={100} />
                )}
                {row.stage === 'failed' && !['failed', 'error'].includes(row.status || '') && (
                  <Link href={path} className={`block text-xs text-amber-300 ${focus}`}>Last task failed</Link>
                )}
              </div>
              <div className="flex min-w-0 items-center justify-end gap-2 text-[13px] text-zinc-300 @4xl:justify-start">
                <RegionFlag region={row.provider === 'linode' ? row.location : null} name={region} className="shrink-0" />
                <span className="truncate" title={region}>{region}</span>
              </div>
              <div className="min-w-0 text-xs"><Address address={row.ip} /></div>
              <div className="text-right tabular-nums">
                <span className="text-[13px] font-medium text-zinc-100">{rateLabel(rate)}{rate !== null && <span className="text-xs text-zinc-400">/h</span>}</span>
                {rate !== null && <p className="mt-1 text-xs text-zinc-400">{estimateLabel(rate)}/mo</p>}
              </div>
              <div className="absolute right-3 top-3 @4xl:static">
                <Actions row={row} refresh={refresh} stale={stale} />
              </div>
            </li>
          );
        })}
      </ul>
    </>
  );
}
