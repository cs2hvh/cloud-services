'use client';

import { useState } from 'react';
import { AlertCircle, ChevronRight, Clock, Copy, Loader2, MapPin, Play, Power, RotateCw, SquareTerminal } from 'lucide-react';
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

const action = 'inline-flex h-10 items-center justify-center gap-2 rounded-lg border border-white/10 bg-white/[.035] px-3.5 text-sm font-medium text-zinc-200 transition-colors hover:bg-white/[.08] focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-50';

export function VpsHeader({ server, uptime, actingPower, onPowerAction, onConsole }: VpsHeaderProps) {
  const [confirm, setConfirm] = useState<'stop' | 'reboot' | null>(null);
  const running = server.status === 'running';
  const stopped = server.status === 'stopped';
  const deploying = server.status === 'provisioning';
  const failed = ['error', 'failed'].includes(server.status);
  const info = server.details?.provisioning;
  const region = server.displayRegion || server.region;
  const tone = running ? 'text-emerald-300 bg-emerald-400/10' : failed
    ? 'text-rose-300 bg-rose-400/10' : stopped ? 'text-zinc-300 bg-zinc-400/10' : 'text-amber-200 bg-amber-300/10';

  return (
    <header className="mb-6">
      <nav aria-label="Breadcrumb" className="flex flex-wrap items-center gap-2 text-[13px] text-zinc-400 mb-6">
        <Link href="/dashboard/services/compute" className="hover:text-white">Compute</Link>
        <ChevronRight size={13} />
        <Link href="/dashboard/services/compute/vps" className="hover:text-white">Virtual machines</Link>
        <ChevronRight size={13} />
        <span className="font-mono text-xs text-zinc-300">#{server.id}</span>
      </nav>

      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-5">
        <div className="flex gap-4 items-center min-w-0">
          <div className="hidden sm:grid place-items-center size-14 shrink-0 rounded-xl bg-zinc-900 border border-white/10">
            <OsImg name={server.os} size={30} className="size-8" />
          </div>
          <div className="min-w-0">
            <div className="flex gap-x-3 gap-y-2 items-center flex-wrap">
              <h1 title={server.name} className="truncate text-2xl sm:text-[28px] font-semibold tracking-tight">{server.name}</h1>
              <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 capitalize text-xs font-medium ${tone}`}>
                <span className="size-1.5 rounded-full bg-current" />{server.status}
              </span>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-zinc-400">
              <span>{server.os}</span>
              {region && <span className="inline-flex gap-1.5 items-center"><MapPin size={14}/>{region}</span>}
              {server.ip && <button type="button" title="Copy primary IP" aria-label={`Copy primary IP ${server.ip}`}
                className="inline-flex gap-1.5 items-center hover:text-sky-300 font-mono text-xs"
                onClick={() => copyToClipboard(server.ip).then(ok => ok ? toast.success('Address copied') : toast.error('Could not copy address'))}>
                {server.ip} <Copy size={13}/>
              </button>}
              {running && uptime && <span className="inline-flex gap-1.5 items-center"><Clock size={14}/>Up {uptime}</span>}
            </div>
          </div>
        </div>

        <div className="flex items-center flex-wrap gap-2 shrink-0">
          {onConsole && <button type="button" className={action} onClick={onConsole}><SquareTerminal size={16}/>Console</button>}
          {running && <>
            <button type="button" className={action} disabled={actingPower} onClick={() => setConfirm('reboot')}>
              <RotateCw size={15}/>Restart
            </button>
            <button type="button" className={action + ' hover:text-rose-300'} disabled={actingPower} onClick={() => setConfirm('stop')}>
              <Power size={15}/>Stop
            </button>
          </>}
          {stopped && <button type="button" className={action + ' bg-sky-400/15 text-sky-300'} disabled={actingPower}
            onClick={() => onPowerAction('start')}><Play size={15}/>Start</button>}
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
        <AlertDialogContent className="bg-[#101216] border-white/10 text-white">
          <AlertDialogHeader>
            <AlertDialogTitle className="break-all">{confirm === 'stop' ? 'Stop' : 'Restart'} {server.name}?</AlertDialogTitle>
            <AlertDialogDescription className="text-zinc-400">
              {confirm === 'stop' ? 'Connections will close. You can start this machine again later. Hourly billing continues while it is stopped.'
                : 'Active connections will close and services will be temporarily unavailable.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="bg-transparent border-white/15">Cancel</AlertDialogCancel>
            <AlertDialogAction className="bg-sky-400 text-zinc-950 hover:bg-sky-300" onClick={() => { if (confirm) onPowerAction(confirm); }}>
              {confirm === 'stop' ? 'Stop server' : 'Restart server'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </header>
  );
}
