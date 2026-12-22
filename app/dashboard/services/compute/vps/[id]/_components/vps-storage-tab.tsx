'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AlertCircle, Check, Database, HardDrive, Loader2, Plus, RefreshCw, Server } from 'lucide-react';
import type { StorageInventory } from '@/lib/services/compute/providers/linode/storage';
import type { StorageCommand } from '@/lib/services/compute/providers/linode/storage-actions';
import type { ServerData } from './types';
import { VpsStorageDialog, type StorageSelection } from './vps-storage-dialog';
import { StorageDetail, type DetailSelection } from './vps-storage-detail';

const panel = 'rounded-lg border border-white/[0.09] bg-[#111216]';
const mono = 'font-mono text-[11px] uppercase tracking-[0.1em] text-white/50';
const mb = (size: number) => `${size.toLocaleString('en-US')} MB`;

function Action({ children, click, tone = 'normal', disabled, title }: {
  children: ReactNode; click: () => void; tone?: 'primary' | 'danger' | 'normal'; disabled?: boolean; title?: string;
}) {
  const color = tone === 'primary' ? 'text-[#6cc4ff] border-[#0095ff]/30 bg-[#0095ff]/10 hover:bg-[#0095ff]/20'
    : tone === 'danger' ? 'text-red-300 border-red-400/20 hover:bg-red-400/10'
      : 'text-white/75 border-white/10 hover:bg-white/[0.06]';
  return (
    <button type="button" onClick={click} disabled={disabled} title={title}
      className={`inline-flex min-h-8 items-center justify-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${color}`}>
      {children}
    </button>
  );
}

function Section({ title, count, action, children }: {
  title: string; count?: number; action?: ReactNode; children: ReactNode;
}) {
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-white">{title}
          {count != null && <span className="ml-2 rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-xs font-normal text-white/55">{count}</span>}
        </h3>
        {action}
      </div>
      <div className={`${panel} divide-y divide-white/[0.07]`}>{children}</div>
    </section>
  );
}

function Notice({ children }: { children: ReactNode }) {
  return <p className="px-5 py-4 text-sm leading-relaxed text-white/60">{children}</p>;
}

type Props = { server: ServerData; onRefresh: () => void };

export function VpsStorageTab({ server, onRefresh }: Props) {
  if (server.provider !== 'linode') return <Notice>Storage management is unavailable for this server type.</Notice>;
  return <StoragePanel key={server.id} server={server} onRefresh={onRefresh} />;
}

function StoragePanel({ server, onRefresh }: Props) {
  const endpoint = `/api/services/compute/vms/${server.id}/storage`;
  const [view, setView] = useState<StorageInventory | null>(null);
  const [selection, setSelection] = useState<StorageSelection | null>(null);
  const [detail, setDetail] = useState<DetailSelection | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [accepted, setAccepted] = useState(false);
  const [rescueRequested, setRescueRequested] = useState(false);
  const notify = useRef(onRefresh);
  useEffect(() => { notify.current = onRefresh; }, [onRefresh]);
  const refresh = () => setRevision(value => value + 1);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reads = 0;

    async function read() {
      setLoading(true);
      try {
        const response = await fetch(endpoint, { signal: controller.signal, cache: 'no-store' });
        const result = await response.json().catch(() => null);
        if (!response.ok || !result?.ok || !result.data) {
          throw new Error(result?.error || 'Unable to load storage. Please retry.');
        }
        if (controller.signal.aborted) return;
        const data: StorageInventory = result.data;
        setView(data);
        setError('');
        const busy = data.state === 'busy' || data.disks.some(d => d.status === 'not ready' || d.status === 'deleting') ||
          data.block_storage?.items.some(v => ['attaching', 'detaching', 'creating', 'deleting'].includes(v.state));
        if (reads > 0 && !busy) notify.current();
        if (busy && ++reads < 12) timer = setTimeout(read, 8000);
      } catch (err) {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : 'Unable to read storage.');
          setView(null);
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }

    if (accepted) {
      // Give the provider time to expose a pending operation. Keep actions
      // unavailable until the next inventory arrives.
      setLoading(true);
      timer = setTimeout(() => { setAccepted(false); notify.current(); }, 5000);
    } else {
      void read();
    }
    return () => { controller.abort(); clearTimeout(timer); };
  }, [endpoint, revision, server.status, accepted]);

  async function requestChange(command: StorageCommand) {
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(command),
    }).catch(() => null);
    const result = await response?.json().catch(() => null);
    if (!response?.ok || !result?.ok || result.data?.status !== 'accepted') {
      throw new Error(result?.error || 'Unable to confirm the request. Refresh the inventory before retrying.');
    }
    setSelection(null);
    setRescueRequested(command.action === 'rescue.boot');
    setAccepted(true);
  }

  if (!view) {
    return (
      <div className={`${panel} flex flex-col items-center gap-3 p-10 text-center text-sm text-white/70`}>
        {loading ? <><Loader2 className="size-5 animate-spin text-[#0095ff]" /><p role="status">Loading storage…</p></>
          : <><AlertCircle className="size-5 text-amber-300" /><p role="alert">{error}</p><Action click={refresh}>Retry</Action></>}
      </div>
    );
  }

  const disabled = loading || !!view.read_only_reason || server.status !== 'stopped';
  const noSpace = view.unallocated_mb === 0 || view.disks.length >= 50;
  const diskLabels = new Map(view.disks.map(d => [d.id, d.label]));
  const storage = view.block_storage;
  const canAttach = view.profiles.some(p => p.can_attach);
  const canCreate = storage?.platform_funded && storage.available_gb >= 10 && storage.available_slots > 0;
  return (
    <div className="space-y-7">
      <div className={`${panel} space-y-4 p-5`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className={mono}>Local storage</div>
            <p className="mt-1 text-xl font-semibold tabular-nums tracking-tight text-white">
              {mb(view.allocated_mb)} <span className="text-sm font-normal text-white/55">allocated of {mb(view.capacity_mb)}</span>
            </p>
          </div>
          <Action click={refresh} disabled={loading}><RefreshCw className={`size-3.5 ${loading ? 'animate-spin' : ''}`} />Refresh</Action>
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-white/10" role="meter" aria-label="Allocated disk capacity in MB"
          aria-valuenow={view.allocated_mb} aria-valuemin={0} aria-valuemax={view.capacity_mb}>
          <div className="h-full rounded-full bg-[#0095ff]" style={{ width: `${100 * view.allocated_mb / view.capacity_mb}%` }} />
        </div>
        <div className="flex flex-wrap justify-between gap-2 text-xs text-white/60">
          <span className="font-mono text-white/80">{mb(view.unallocated_mb)} unallocated</span>
          <span>Disk allocation excludes usage inside the OS.</span>
        </div>
        {accepted ? (
          <p role="status" className="flex items-center gap-2 text-xs text-[#6cc4ff]">
            <Check className="size-4" />Request accepted. Refreshing storage shortly…
          </p>
        ) : view.read_only_reason && (
          <p className="border-t border-white/10 pt-3 text-xs leading-relaxed text-white/65">{view.read_only_reason}</p>
        )}
      </div>

      <Section title="Local disks" count={view.disks.length} action={
        <Action click={() => setSelection({ action: 'disk.create' })} disabled={disabled || noSpace} tone="primary"
          title={noSpace ? 'Requires unallocated space and a free disk slot' : undefined}>
          <Plus className="size-3.5" />Create disk
        </Action>
      }>
        {!view.disks.length && <Notice>No local disks are configured.</Notice>}
        {view.disks.map(disk => {
          const assigned = view.profiles.filter(p => p.devices.some(dev => dev.disk_id === disk.id));
          return (
            <div key={disk.id} className="flex flex-col gap-3 p-4 lg:flex-row lg:items-center lg:justify-between">
              <div className="flex min-w-0 items-start gap-3">
                <HardDrive className="mt-0.5 size-4 shrink-0 text-[#6cc4ff]" />
                <div className="min-w-0 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="break-all text-sm font-semibold text-white">{disk.label}</span>
                    <span className={`rounded px-1.5 py-0.5 text-[11px] ${disk.status === 'ready' ? 'bg-emerald-400/10 text-emerald-300' : 'bg-amber-300/10 text-amber-200'}`}>{disk.status}</span>
                  </div>
                  <p className="font-mono text-xs text-white/65">
                    {mb(disk.size_mb)} · {disk.filesystem}
                    {disk.encrypted != null && (disk.encrypted ? ' · Encrypted' : ' · Unencrypted')}
                  </p>
                  {!!assigned.length && <p className="break-words text-xs text-white/50">Used by {assigned.map(p => p.label).join(', ')}</p>}
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <Action click={() => setDetail({ key: 'disk_id', id: disk.id })}>Disk details</Action>
                <Action disabled={disabled} click={() => setSelection({ action: 'disk.rename', target: disk })}>Rename</Action>
                {disk.can_reset_password && <Action disabled={disabled} click={() => setSelection({ action: 'disk.password', target: disk })}>Reset password</Action>}
                {disk.can_grow && <Action disabled={disabled} click={() => setSelection({ action: 'disk.grow', target: disk })}>Grow</Action>}
                {disk.can_clone && <Action disabled={disabled} click={() => setSelection({ action: 'disk.clone', target: disk })}>Clone</Action>}
                {disk.can_delete && <Action disabled={disabled} tone="danger" click={() => setSelection({ action: 'disk.delete', target: disk })}>Delete</Action>}
              </div>
            </div>
          );
        })}
      </Section>

      <Section title="Boot profiles" count={view.profiles.length} action={view.can_create_profile && (
        <Action tone="primary" disabled={disabled} click={() => setSelection({ action: 'profile.create' })}>
          <Plus className="size-3.5" />Create profile
        </Action>
      )}>
        {!view.profiles.length && <Notice>No boot profiles are configured. Contact support to set up the first profile.</Notice>}
        {view.profiles.map(profile => (
          <div key={profile.id} className="space-y-3 p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 items-start gap-3">
                <Server className="mt-0.5 size-4 shrink-0 text-[#6cc4ff]" />
                <div className="min-w-0">
                  <h4 className="break-all text-sm font-semibold text-white">{profile.label}</h4>
                  <p className="mt-1 font-mono text-xs text-white/60">
                    {profile.kernel ?? 'Kernel unavailable'} · {profile.root_device ?? 'Root device unavailable'}
                  </p>
                </div>
              </div>
                <div className="flex flex-wrap gap-2">
                  <Action click={() => setDetail({ key: 'profile_id', id: profile.id })}>Profile details</Action>
                  {profile.bootable && <Action disabled={disabled} tone="primary" click={() => setSelection({ action: 'profile.boot', target: profile })}>Boot with profile</Action>}
                  {profile.can_update && <Action disabled={disabled} click={() => setSelection({ action: 'profile.update', target: profile })}>Edit devices &amp; kernel</Action>}
                  {profile.can_update && view.can_create_profile && <Action disabled={disabled} click={() => setSelection({ action: 'profile.create', source: profile })}>Copy settings</Action>}
                  {profile.editable && <Action disabled={disabled} click={() => setSelection({ action: 'profile.rename', target: profile })}>Rename</Action>}
                  {profile.can_delete && <Action tone="danger" disabled={disabled} click={() => setSelection({ action: 'profile.delete', target: profile })}>Delete</Action>}
                </div>
            </div>
            <div className="flex flex-wrap gap-2">
              {profile.devices.map(device => (
                <div key={device.slot} className="max-w-full break-all rounded-md border border-white/10 bg-black/20 px-3 py-2 text-xs text-white/75">
                  <span className="mr-2 font-mono text-[#6cc4ff]">/dev/{device.slot}</span>
                  {device.disk_id ? diskLabels.get(device.disk_id) : device.volume_label ?? 'Unavailable device'}
                </div>
              ))}
            </div>
            {!profile.editable && <p className="text-xs text-white/55">Editing is unavailable for this device or network configuration.</p>}
          </div>
        ))}
      </Section>

      <Section title="Rescue mode" action={
        <Action disabled={disabled || view.state !== 'stopped' || !view.rescue_network || !view.disks.length}
          click={() => setSelection({ action: 'rescue.boot' })}>Boot into rescue mode</Action>
      }>
        <div className="space-y-2 p-4 text-sm leading-relaxed text-white/65">
          {rescueRequested && (
            <p role="status" className="text-[#6cc4ff]">
              Rescue boot requested. Once the server is running, verify the Finnix prompt in the console.
            </p>
          )}
          <p>Use a temporary recovery system to inspect local disks. You need console access to get started.
            SSH is off by default and console availability is unverified.</p>
          <p className="text-xs text-white/55">To return to your OS, unmount any disks you mounted, stop the server
            and boot a normal profile. Contact support if the console or profile is unavailable.</p>
          {(!view.rescue_network || !view.disks.length) && (
            <p className="text-xs text-amber-200">Rescue requires verified network settings and at least one local disk.</p>
          )}
        </div>
      </Section>

      <Section title="Block storage" count={storage?.items.length} action={storage?.platform_funded && (
        <Action tone="primary" disabled={disabled || !canCreate} click={() => setSelection({ action: 'volume.create' })}>
          <Plus className="size-3.5" />Create volume
        </Action>
      )}>
        {storage?.platform_funded ? (
          <div className="space-y-2 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span className="font-medium text-sky-200">Platform-funded allowance · {storage.region}</span>
              <span className="font-mono text-xs text-zinc-300">{storage.allocated_gb} of {storage.max_gb} GB allocated</span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-white/10">
              <div className="h-full bg-sky-400" style={{ width: `${Math.min(100, storage.allocated_gb / storage.max_gb * 100)}%` }}/>
            </div>
            <p className="text-xs leading-relaxed text-zinc-400">
              {storage.available_slots} of {storage.max_volumes} volume slots available. Detached volumes count toward your allowance.
              {!canCreate && ' New volumes require a free slot and at least 10 GB of available capacity.'}
            </p>
          </div>
        ) : <Notice>{storage ? 'New volumes require a funded storage allowance in this region.' : 'Volume provisioning is unavailable.'}</Notice>}
        {storage?.items.map(volume => (
          <div key={volume.id} className="flex flex-wrap items-center justify-between gap-3 p-4">
            <div className="flex min-w-0 items-center gap-3">
              <Database className="size-4 shrink-0 text-sky-300" />
              <div className="min-w-0">
                <h4 className="break-all text-sm font-medium text-zinc-100">{volume.label}</h4>
                <p className="mt-1 text-xs text-zinc-400">{volume.size_gb} GB · {volume.state === 'other_server' ? 'Assigned to another server'
                  : volume.state === 'review' ? 'Contact support to verify status'
                    : volume.state === 'deleting' ? 'Verifying deletion · capacity still reserved' : volume.state}</p>
              </div>
            </div>
            {volume.state === 'attached' && (
              <Action disabled={disabled || !view.volumes_complete} click={() => setSelection({ action: 'volume.detach', target: volume })}>Detach</Action>
            )}
            {volume.state === 'detached' && (
              <div className="flex flex-wrap gap-2">
                <Action disabled={disabled || !canAttach} click={() => setSelection({ action: 'volume.attach', target: volume })}>Attach to profile</Action>
                <Action tone="danger" disabled={disabled} click={() => setSelection({ action: 'volume.delete', target: volume })}>Delete volume</Action>
              </div>
            )}
          </div>
        ))}
        {storage?.items.some(v => v.state === 'detached') && !canAttach && <Notice>Attaching requires a supported public boot profile with a free device slot.</Notice>}
        {!view.volumes_complete && <Notice>Some volume information is unavailable. Refresh to try again.</Notice>}
        {view.volumes_complete && !view.volumes.length && !storage?.items.length && <Notice>No block storage volumes are attached.</Notice>}
        {!storage && view.volumes.map((volume, index) => (
          <div key={index} className="flex flex-wrap items-center justify-between gap-3 p-4 text-sm">
            <span className="flex min-w-0 items-center gap-2 break-all text-white"><Database className="size-4 shrink-0 text-[#6cc4ff]" />{volume.label}</span>
            <span className="font-mono text-xs text-white/65">{volume.size_gb.toLocaleString('en-US')} GB · {volume.status.replaceAll('_', ' ')}</span>
          </div>
        ))}
      </Section>
      {detail && <StorageDetail selection={detail} endpoint={endpoint} close={() => setDetail(null)} />}
      {selection && <VpsStorageDialog selection={selection} inventory={view} serverName={server.name}
        onClose={() => setSelection(null)} onSubmit={requestChange} />}
    </div>
  );
}
