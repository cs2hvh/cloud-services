'use client';

import { ArrowUpRight, Box, CalendarClock, Copy, DatabaseBackup, HardDrive, LockKeyhole, Settings2, Terminal } from 'lucide-react';
import Link from 'next/link';
import { HOURS_IN_MONTH } from '@/lib/pricing/hours';
import { type ServerActions, type ServerData } from './types';

interface VpsOverviewTabProps extends ServerActions {
  server: ServerData;
  isRunning: boolean;
  isProvisioning: boolean;
  isFailed: boolean;
  isRDP: boolean;
  accessCmd: string;
  memGB: number;
  monthlyCost: number;
  dailyCost: number;
  onResize?: () => void;
  onTab?: (tab: string) => void;
}

const panel = 'rounded-xl border border-white/10 bg-[#101216] p-5 sm:p-6 min-w-0';
const title = 'inline-flex items-center gap-2.5 text-base font-semibold tracking-tight text-zinc-100';
const action = 'flex items-center gap-1.5 text-sm text-sky-300 hover:text-sky-200 transition-colors';
const muted = 'text-sm leading-5 text-zinc-400';

function Row({ label, value, copy }: { label: string; value: string; copy?: () => void }) {
  return <div className="flex items-start justify-between gap-3 py-3 text-sm">
    <dt className="text-zinc-400">{label}</dt>
    <dd className="flex items-center gap-2 text-right text-zinc-100 font-medium min-w-0">
      <span className="break-all">{value}</span>
      {copy && <button type="button" onClick={copy} aria-label={`Copy ${label}`} className="text-zinc-400 hover:text-sky-300"><Copy size={14}/></button>}
    </dd>
  </div>;
}

export function VpsOverviewTab({
  server, isRunning, isProvisioning, isFailed, isRDP, accessCmd, memGB, monthlyCost, dailyCost, copyToClipboard, onResize, onTab,
}: VpsOverviewTabProps) {
  const linode = server.provider === 'linode' ? server.details?.linode : undefined;
  const date = (s: string) => new Date(s).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const rate = Number(server.hourly_cost);
  const priced = server.hourly_cost != null && Number.isFinite(rate) && rate >= 0;
  const address = linode?.ipv6?.split('/')[0];

  return (
    <div className="grid gap-4 @min-[880px]:grid-cols-[minmax(0,1.65fr)_minmax(320px,1fr)]">
      <div className="space-y-4 min-w-0">
        <section className={panel}>
          <div className="flex items-center justify-between gap-3">
            <h2 className={title}><Terminal size={18} className="text-sky-300"/>Connect</h2>
            {onTab && <button className={action} onClick={() => onTab('networking')}>Network details <ArrowUpRight size={15}/></button>}
          </div>
          <p className={muted + ' mt-2'}>
            {isRunning ? (isRDP ? 'Use this address in Remote Desktop.' : 'Run this command in your terminal with the credentials configured at deployment.')
              : isProvisioning ? 'Connection details will be available when provisioning finishes.'
              : isFailed ? 'Check the server status before connecting.' : 'Start the server before connecting.'}
          </p>
          {accessCmd && <div className="mt-4 flex gap-3 items-center justify-between py-3 pl-4 pr-2.5 rounded-lg border border-white/10 bg-[#08090b]">
            <code className="text-[13px] text-zinc-100 break-all">{!isRDP && <span aria-hidden className="text-sky-400 mr-2">$</span>}{accessCmd}</code>
            <button type="button" className="flex items-center gap-2 text-xs font-medium text-zinc-200 hover:text-white rounded-md border border-white/15 px-2.5 py-1.5 hover:bg-white/10"
              onClick={() => copyToClipboard(accessCmd, isRDP ? 'Remote desktop address' : 'SSH command')}>
              <Copy size={13}/>Copy
            </button>
          </div>}
          <dl className="mt-2 divide-y divide-white/[0.06]">
            <Row label="Primary IPv4" value={server.ip || 'Unassigned'} copy={server.ip ? () => copyToClipboard(server.ip, 'IPv4') : undefined}/>
            {address && <Row label="IPv6" value={address} copy={() => copyToClipboard(address, 'IPv6')}/>}
          </dl>
        </section>

        <section className={panel}>
          <div className="flex items-center justify-between">
            <h2 className={title}><Box size={18} className="text-sky-300"/>Configuration</h2>
            {onResize && !isProvisioning && !isFailed &&
              <button type="button" className={action} onClick={onResize}><Settings2 size={15}/>Resize</button>}
          </div>
          <dl className="mt-3 grid @min-[620px]:grid-cols-2 gap-x-7">
            <Row label="Compute" value={`${server.cpu_cores} vCPU`}/>
            <Row label="Memory" value={`${memGB} GB`}/>
            <Row label="Local disk" value={`${server.disk_gb} GB`}/>
            <Row label="Operating system" value={server.os || 'Unavailable'}/>
            <Row label="Region" value={server.displayRegion || server.region || 'Unavailable'}/>
            <Row label="Created" value={date(server.created_at)}/>
          </dl>
          {server.provider === 'linode' && !isProvisioning && !isFailed && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/10 pt-4 mt-2">
              <span className={muted}>Start a new VM with these settings and a fresh disk.</span>
              <Link href={`/dashboard/services/compute/vps/new?configuration=${server.id}`} className={action}>
                Use configuration <ArrowUpRight size={15}/>
              </Link>
            </div>
          )}
        </section>
      </div>
      <div className="space-y-4 min-w-0">
        <section className={panel}>
          <h2 className={title}><CalendarClock size={18} className="text-sky-300"/>Estimated cost</h2>
          {priced ? <>
            <div className="mt-4 text-3xl font-semibold tracking-tight tabular-nums">
              ${Number(monthlyCost).toFixed(2)} <span className="text-sm tracking-normal text-zinc-400 font-normal">/ month</span>
            </div>
            <p className={muted + ' mt-1'}>Based on {HOURS_IN_MONTH} hours at this rate.</p>
            <dl className="mt-3 divide-y divide-white/[0.06]">
              <Row label="Hourly" value={`$${rate.toFixed(5)}`}/>
              <Row label="Daily" value={`$${dailyCost.toFixed(2)}`}/>
              {server.billing_start && <Row label="Billing since" value={date(server.billing_start)}/>}
            </dl>
          </> : <p className={muted + ' mt-2'}>Pricing is unavailable.</p>}
          <p className={`text-sm my-3 ${server.status === 'stopped' ? 'text-amber-200' : 'text-zinc-400'}`}>Stopped VMs remain billable.</p>
          <Link className={action} href="/dashboard/billing">Billing history <ArrowUpRight size={15}/></Link>
        </section>

        {server.provider === 'linode' && <section className={panel}>
          <h2 className={title}><LockKeyhole size={18} className="text-sky-300"/>Protection</h2>
          <button type="button" onClick={() => onTab?.('backups')} className="mt-3 py-3 flex items-center gap-2 w-full text-sm text-left hover:text-sky-300">
            <DatabaseBackup size={16} className="text-zinc-400"/>Backups
            <span className="ml-auto text-zinc-300">{linode?.backups_enabled == null ? 'Check status' : linode.backups_enabled ? 'Enabled' : 'Off'}</span>
            <ArrowUpRight size={15}/>
          </button>
          <button type="button" onClick={() => onTab?.('storage')} className="pt-3 border-t border-white/10 flex items-center gap-2 w-full text-sm text-left hover:text-sky-300">
            <HardDrive size={16} className="text-zinc-400"/>Disk encryption
            <span className="ml-auto text-zinc-300">{linode?.disk_encryption == null ? 'Check disks' : linode.disk_encryption ? 'Enabled' : 'Off'}</span>
            <ArrowUpRight size={15}/>
          </button>
        </section>}
      </div>
    </div>
  );
}
