'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Camera, DatabaseBackup, Loader2, RefreshCw, RotateCcw, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import type { ServerData } from './types';
import { ServerPreferences } from './vm-controls';

interface BackupEntry {
  id: number;
  label: string | null;
  status: string;
  type: 'auto' | 'snapshot';
  created: string;
  finished: string | null;
  available: boolean;
  region: string;
  disks: Array<{ label: string; size: number; filesystem: string }>;
  configs?: string[];
}

interface BackupsPayload {
  enabled: boolean;
  backups: {
    automatic: BackupEntry[];
    snapshot: { current: BackupEntry | null; in_progress: BackupEntry | null };
  };
  pricing: { hourlyUSD: number | null; monthlyUSD: number | null };
}

type Action = 'enable' | 'cancel' | 'snapshot' | 'restore';
type Confirmation = { action: Exclude<Action, 'restore'> } | { action: 'restore'; point: BackupEntry };

const panel = 'rounded-xl border border-white/10 bg-[#111214] p-5';
const button = 'inline-flex items-center justify-center gap-2 rounded-lg border border-white/15 px-3.5 h-9 text-sm font-medium hover:bg-white/5 disabled:opacity-40 disabled:cursor-not-allowed';
const primary = 'inline-flex items-center justify-center gap-2 rounded-lg px-4 h-10 text-sm font-semibold bg-sky-400 hover:bg-sky-300 text-zinc-950 disabled:opacity-40 disabled:cursor-not-allowed';
const danger = 'inline-flex items-center justify-center gap-2 rounded-lg px-4 h-10 text-sm font-semibold bg-rose-600 hover:bg-rose-500 text-white disabled:opacity-40 disabled:cursor-not-allowed';

function when(value: string) {
  const date = new Date(/(?:Z|[+-]\d\d:?\d\d)$/i.test(value) ? value : value + 'Z');
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : 'Unknown date';
}

function pending(b: BackupEntry) {
  return ['pending', 'running', 'needsPostProcessing'].includes(b.status);
}

function restoreLabel(b: BackupEntry) {
  if (pending(b)) return 'In progress';
  if (b.status !== 'successful' || !b.finished) return b.status === 'failed' ? 'Failed' : 'Incomplete';
  if (!b.available || !b.disks?.length) return 'Unavailable';
  return 'Available';
}

export function LinodeBackupsTab({ server }: { server: ServerData }) {
  // A VM switch must discard every selection and confirmation from the last VM.
  return <BackupPanel key={server.id} server={server} />;
}

function BackupPanel({ server }: { server: ServerData }) {
  const [data, setData] = useState<BackupsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [actionError, setActionError] = useState('');
  const [acting, setActing] = useState(false);
  const [selection, setSelection] = useState<Confirmation | null>(null);
  const [confirmation, setConfirmation] = useState('');
  const [label, setLabel] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const lastRead = useRef(0);
  const pendingAction = useRef(false);
  const endpoint = `/api/services/compute/vms/${server.id}/backups`;

  const refresh = useCallback(async () => {
    const read = ++lastRead.current;
    setLoading(true);
    try {
      const response = await fetch(endpoint, { cache: 'no-store' });
      const result = await response.json();
      if (!response.ok || !result?.ok || !result.backups || !result.pricing) throw new Error();
      if (lastRead.current === read) {
        setData(result);
        setLoadError(false);
      }
    } catch {
      if (lastRead.current === read) setLoadError(true);
    } finally {
      if (lastRead.current === read) setLoading(false);
    }
  }, [endpoint]);

  useEffect(() => {
    void refresh();
    return () => { lastRead.current++; };
  }, [refresh]);

  const snapshot = data?.backups.snapshot;
  const inProgress = Boolean(snapshot?.in_progress || data?.backups.automatic?.some(pending));
  useEffect(() => {
    if (!inProgress || selection || acting || loading || loadError) return;
    const timer = setTimeout(() => void refresh(), 15_000);
    return () => clearTimeout(timer);
  }, [refresh, inProgress, selection, acting, loading, loadError]);

  const open = (target: Confirmation) => {
    setSelection(target);
    setConfirmation('');
    setActionError('');
    dialog.current?.showModal();
  };
  const close = () => {
    dialog.current?.close();
    setSelection(null);
  };

  const act = async () => {
    if (!selection || pendingAction.current || (selection.action === 'restore' && confirmation !== server.name)) return;
    pendingAction.current = true;
    setActing(true);
    const { action } = selection;
    const body = action === 'restore'
      ? { action, backupId: selection.point.id, overwrite: true }
      : action === 'snapshot' ? { action, label: label.trim() || undefined } : { action };
    try {
      const res = await fetch(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const result = await res.json().catch(() => null);
      if (!res.ok || !result?.ok) {
        setActionError(result?.error || 'Update not confirmed. Refresh the backup status before retrying.');
      } else {
        if (action === 'snapshot') setLabel('');
        toast.success({
          enable: 'Backups enabled', cancel: 'Backups cancelled',
          restore: 'Restore started', snapshot: 'Snapshot started',
        }[action]);
      }
    } catch {
      setActionError('Update not confirmed. Refresh the backup status before retrying.');
    } finally {
      close();
      await refresh();
      pendingAction.current = false;
      setActing(false);
    }
  };

  if (!data && loading) {
    return <p role="status" className={panel + ' flex items-center gap-2 text-sm text-zinc-400'}><Loader2 className="size-4 animate-spin" />Checking backups…</p>;
  }

  const errors = (
    <>
      {loadError && <div role="alert" className="flex items-center gap-3 justify-between flex-wrap rounded-lg border border-amber-400/25 bg-amber-400/5 p-4 text-sm text-amber-100">
        <span>Could not refresh backups.{data ? ' The last available data is shown.' : ''}</span>
        <button type="button" className={button} disabled={loading} onClick={() => void refresh()}>Retry</button>
      </div>}
      {actionError && <p role="alert" className="rounded-lg border border-rose-400/25 p-4 text-sm text-rose-200">{actionError}</p>}
    </>
  );
  if (!data) return errors;

  const entries = [snapshot?.in_progress, snapshot?.current, ...(data.backups.automatic ?? [])]
    .filter((b): b is BackupEntry => !!b);
  const { hourlyUSD, monthlyUSD } = data.pricing;
  const quoted = hourlyUSD != null && hourlyUSD > 0 && monthlyUSD != null;
  const cost = quoted ? `$${hourlyUSD.toFixed(5)}/hr · $${monthlyUSD.toFixed(2)}/mo estimate` : 'Backup price unavailable';
  const busy = acting || loading || loadError || !['running', 'stopped'].includes(server.status);
  const replace = !!snapshot?.current;
  const selected = selection?.action === 'restore' ? selection.point : null;
  const confirmText = selection?.action === 'snapshot' ? (replace ? 'Replace snapshot' : 'Create snapshot')
    : selection?.action === 'cancel' ? 'Cancel backups' : selected ? 'Overwrite and restore' : 'Enable backups';

  return (
    <div className="space-y-5">
      {errors}
      <section className={panel}>
        <div className="flex items-center justify-between flex-wrap gap-3">
          <h3 className="flex items-center gap-2.5 text-base font-semibold"><DatabaseBackup className="size-5 text-sky-300" />
            Backups {data.enabled ? 'enabled' : 'off'}
          </h3>
          <button type="button" className={button} disabled={loading || acting} onClick={() => void refresh()}>
            <RefreshCw className={'size-3.5' + (loading ? ' animate-spin' : '')} />Refresh
          </button>
        </div>
        <p className="mt-3 text-sm text-zinc-300 tabular-nums">{cost}</p>
        <p className="mt-2 text-[13px] leading-5 text-zinc-400">
          Automatic backups and one manual snapshot cover local disks. Attached volumes are excluded.
          Backup copies are unencrypted, even when local disk encryption is on.
        </p>
        {!quoted && <p className="mt-2 text-sm text-amber-200">Contact support to verify the rate before changing your subscription.</p>}
        {!data.enabled && <button type="button" className={primary + ' mt-4'} disabled={busy || !quoted} onClick={() => open({ action: 'enable' })}>
          <ShieldCheck className="size-4" />Enable backups
        </button>}
      </section>
      {data.enabled && <>
        <ServerPreferences server={server} schedule />

        <section className={panel}>
          <h3 className="text-base font-semibold">Manual snapshot</h3>
          <p className="mt-1 mb-4 text-[13px] text-zinc-400">
            {replace ? 'Taking a new snapshot permanently replaces the current one.' : 'Save the current state of your local disks.'}
          </p>
          <div className="flex flex-wrap gap-3">
            <input aria-label="Snapshot name" className="min-w-0 grow rounded-lg border border-white/15 bg-zinc-950 px-3 h-9 text-sm"
              maxLength={64} disabled={busy || inProgress} value={label} onChange={event => setLabel(event.target.value)} placeholder="Snapshot name (optional)" />
            <button type="button" disabled={busy || inProgress} className={button} onClick={() => open({ action: 'snapshot' })}>
              <Camera className="size-4" />{snapshot?.in_progress ? 'Snapshot in progress…' : 'Take snapshot'}
            </button>
          </div>
        </section>

        <section className={panel}>
          <h3 className="text-base font-semibold">Restore points</h3>
          {!entries.length && <p className="mt-3 text-sm text-zinc-400">No restore points yet. Take a snapshot or wait for the next scheduled backup.</p>}
          {entries.map(b => {
            const state = restoreLabel(b);
            const size = b.disks?.reduce((n, disk) => n + disk.size, 0);
            return (
              <div key={`${b.type}-${b.id}`} className="mt-4 border-t border-white/10 pt-4">
                <div className="flex items-center justify-between gap-3 flex-wrap">
                  <div className="min-w-0">
                    <p className="text-sm font-medium break-words">{b.type === 'snapshot' ? b.label || 'Manual snapshot' : 'Automatic backup'}</p>
                    <p className="mt-1 text-xs text-zinc-400 tabular-nums">{when(b.created)} · {b.region}
                      {size > 0 && ` · ${(size / 1024).toFixed(1)} GB`}
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className={`text-xs ${state === 'Available' ? 'text-emerald-300' : 'text-amber-300'}`}>{state}</span>
                    <button type="button" className={button} disabled={busy || inProgress || state !== 'Available'}
                      onClick={() => open({ action: 'restore', point: b })}>
                      <RotateCcw className="size-3.5" />Restore
                    </button>
                  </div>
                </div>
                {!!b.disks?.length && <details className="mt-2 text-xs text-zinc-400">
                  <summary className="cursor-pointer hover:text-white">Disk details · {b.disks.length} {b.disks.length === 1 ? 'disk' : 'disks'}</summary>
                  <ul className="mt-2 space-y-1.5">
                    {b.disks.map((disk, i) => <li key={i} className="break-words">{disk.filesystem} · {disk.size.toLocaleString()} MB</li>)}
                  </ul>
                  {b.finished && <p className="mt-2">Completed {when(b.finished)}</p>}
                  <p className="mt-1 font-mono">Backup #{b.id}</p>
                </details>}
              </div>
            );
          })}
        </section>
        <section className={panel + ' flex items-center justify-between gap-4 flex-wrap'}>
          <p className="text-sm text-zinc-400">Cancelling deletes all automatic backups and the manual snapshot.</p>
          <button type="button" disabled={busy || inProgress || !quoted} className={button + ' text-rose-300'}
            onClick={() => open({ action: 'cancel' })}>Cancel backups</button>
        </section>
      </>}

      <dialog ref={dialog} onCancel={e => { if (acting) e.preventDefault(); else setSelection(null); }}
        aria-labelledby="backup-confirm-title" className="m-auto w-[min(440px,calc(100%-2rem))] rounded-xl border border-white/15 bg-[#121214] p-6 text-white backdrop:bg-black/75">
        <h3 id="backup-confirm-title" className="text-lg font-semibold">{confirmText}?</h3>
        {selected ? <>
          <p className="mt-3 text-sm text-zinc-300 leading-6">The restore point from {when(selected.created)} replaces all local disks and boot configurations on this server. Later changes will be lost. The server may need to be started again.</p>
          <p className="mt-2 text-sm text-zinc-400">To keep both versions, deploy a new server from this backup instead.</p>
          <label className="mt-5 block text-sm break-words">Type <strong>{server.name}</strong> to confirm
            <input autoComplete="off" className="mt-2 w-full rounded-lg border border-white/15 bg-zinc-950 px-3 h-10" value={confirmation} onChange={e => setConfirmation(e.target.value)} />
          </label>
        </> : <p className="mt-3 text-sm text-zinc-300 leading-6">
          {selection?.action === 'snapshot' ? (replace
            ? `This permanently deletes your manual snapshot from ${when(snapshot.current!.created)}. Automatic backups are unaffected.`
            : 'Save a new manual snapshot of this server?')
            : selection?.action === 'cancel' ? 'This permanently deletes all restore points and removes the backup add-on charge.'
            : `Add automatic backups to ${server.name} for ${cost}.`}
        </p>}
        <div className="mt-5 flex justify-end flex-wrap gap-3">
          <button type="button" className={button} disabled={acting} onClick={close}>Go back</button>
          <button type="button" className={selected || selection?.action === 'cancel' || (selection?.action === 'snapshot' && replace) ? danger : primary}
            disabled={busy || !!(selected && (!server.name || confirmation !== server.name))}
            onClick={act}>
            {acting && <Loader2 className="size-4 animate-spin" />}{confirmText}
          </button>
        </div>
      </dialog>
    </div>
  );
}
