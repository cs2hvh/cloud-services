'use client';

import { useState } from 'react';
import { AlertCircle, ChevronRight, Copy, Loader2 } from 'lucide-react';
import Link from 'next/link';
import { toast } from 'sonner';
import { OsImg } from '@/components/dashboard/compute/vps/os-icons';
import { copyToClipboard } from '@/lib/utils/safe-clipboard';
import { AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription,
  AlertDialogFooter, AlertDialogAction, AlertDialogCancel } from '@/components/ui/alert-dialog';
import { type ServerData } from './types';

interface VpsHeaderProps {
  server: ServerData;
  uptime: string;
  actingPower: boolean;
  memGB: number;
  monthlyCost: number;
  accessCmd: string;
  onPowerAction: (action: 'start' | 'stop' | 'reboot') => void;
  onConsole?: () => void;
}

const action = 'vm-command';

export function VpsHeader({ server, uptime, actingPower, onPowerAction, onConsole }: VpsHeaderProps) {
  const [confirm, setConfirm] = useState<'stop' | 'reboot' | null>(null);
  const running = server.status === 'running';
  const stopped = server.status === 'stopped';
  const deploying = server.status === 'provisioning';
  const failed = ['error', 'failed'].includes(server.status);
  const info = server.details?.provisioning;
  const region = server.displayRegion || server.region;
  const tone = running ? 'text-emerald-300' : failed ? 'text-rose-300' : stopped ? 'text-zinc-300' : 'text-amber-200';

  return (
    <header className="mb-6">
      <nav aria-label="Breadcrumb" className="vm-caption flex flex-wrap items-center gap-2 mb-4">
        <Link href="/dashboard/services/compute" className="hover:text-white">Compute</Link>
        <ChevronRight size={13} />
        <Link href="/dashboard/services/compute/vps" className="hover:text-white">Virtual machines</Link>
        <ChevronRight size={13} />
        <span className="font-mono text-xs text-zinc-300">#{server.id}</span>
      </nav>

      <div className="flex flex-col @[850px]:flex-row @[850px]:items-center justify-between gap-4">
        <div className="flex gap-4 items-center min-w-0">
          <div className="hidden sm:grid place-items-center size-12 shrink-0">
            <OsImg name={server.os} size={36} className="size-9" />
          </div>
          <div className="min-w-0">
            <div className="flex gap-x-3 gap-y-2 items-center flex-wrap">
              <h1 title={server.name} className="min-w-0 truncate text-[27px] sm:text-[34px] leading-tight font-semibold tracking-[-.025em]">{server.name}</h1>
              <span className={`inline-flex items-center gap-2 font-mono text-[11px] font-medium uppercase tracking-[.1em] ${tone}`}>
                <span className="size-1.5 rounded-full bg-current" />{server.status}
              </span>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[13px] text-zinc-400">
              <span>{server.os}</span>
              {region && <span className="inline-flex gap-1.5 items-center">{region}</span>}
              {server.ip && <button type="button" title="Copy primary IP" aria-label={`Copy primary IP ${server.ip}`}
                className="inline-flex gap-1.5 items-center hover:text-sky-300 font-mono text-xs"
                onClick={() => copyToClipboard(server.ip).then(ok => ok ? toast.success('Address copied') : toast.error('Could not copy address'))}>
                {server.ip} <Copy size={13}/>
              </button>}
              {running && uptime && <span className="inline-flex gap-1.5 items-center">Up {uptime}</span>}
            </div>
          </div>
        </div>

        <div className="flex items-center flex-wrap gap-2 shrink-0">
          {onConsole && <button type="button" className={action + ' vm-command-primary'} onClick={onConsole}>Console</button>}
          {running && <>
            <button type="button" className={action} disabled={actingPower} onClick={() => setConfirm('reboot')}>
              Restart
            </button>
            <button type="button" className={action + ' hover:!text-rose-300'} disabled={actingPower} onClick={() => setConfirm('stop')}>
              Stop
            </button>
          </>}
          {stopped && <button type="button" className={action + ' !border-emerald-400/25 !text-emerald-300'} disabled={actingPower}
            onClick={() => onPowerAction('start')}>Start</button>}
          {actingPower && <Loader2 className="animate-spin text-sky-300" size={16} aria-label="Sending request" />}
        </div>
      </div>

      {deploying && <div role="status" className="mt-5 rounded-lg border border-sky-400/20 bg-sky-400/5 px-4 py-3 text-sm text-sky-200">
        <div className="flex gap-2 items-center"><Loader2 size={15} className="animate-spin" />{info?.message || 'Provisioning your server…'}</div>
        {info?.progress != null && <progress className="w-full h-1 mt-3 accent-sky-400" max={100} value={info.progress}/>}
      </div>}
      {(failed || info?.stage === 'failed') && <div role="alert" className="mt-4 rounded-lg border border-amber-400/20 bg-amber-400/5 p-4 text-sm text-amber-200 flex gap-2 items-center">
        <AlertCircle className="shrink-0" size={16}/>
        {info?.stage === 'failed' && info.message ? info.message : 'The server needs attention. Contact support if this status persists.'}
      </div>}

      <AlertDialog open={!!confirm} onOpenChange={open => { if (!open) setConfirm(null); }}>
        <AlertDialogContent className="vm-workspace rounded-[5px] bg-[#111216] border-white/10 text-white">
          <AlertDialogHeader>
            <AlertDialogTitle className="break-all">{confirm === 'stop' ? 'Stop' : 'Restart'} {server.name}?</AlertDialogTitle>
            <AlertDialogDescription className="text-zinc-400">
              {confirm === 'stop' ? 'Connections will close. You can start this machine again later. Hourly billing continues while it is stopped.'
                : 'Active connections will close and services will be temporarily unavailable.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="bg-transparent border-white/15">Cancel</AlertDialogCancel>
            <AlertDialogAction className="vm-command vm-command-primary" onClick={() => { if (confirm) onPowerAction(confirm); }}>
              {confirm === 'stop' ? 'Stop server' : 'Restart server'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </header>
  );
}
