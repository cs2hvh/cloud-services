'use client';

import { useEffect, useState } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import type { StorageInventory } from '@/lib/services/compute/providers/linode/storage';

export type DetailSelection = { key: 'disk_id' | 'profile_id'; id: number };
type Detail = {
  created_at: string | null;
  updated_at: string | null;
  disk?: StorageInventory['disks'][number];
  profile?: StorageInventory['profiles'][number];
  disks?: StorageInventory['disks'];
  profiles?: Array<{ id: number; label: string }>;
};

const date = (value: string | null) => value ? new Date(value).toLocaleString() : 'Unavailable';

export function StorageDetail({ endpoint, selection, close }: {
  endpoint: string; selection: DetailSelection; close: () => void;
}) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    fetch(`${endpoint}?${selection.key}=${selection.id}`, { cache: 'no-store', signal: controller.signal })
      .then(async response => {
        const result = await response.json();
        const item = selection.key === 'disk_id' ? result.data?.disk : result.data?.profile;
        if (!response.ok || !result.ok || item?.id !== selection.id) throw new Error();
        if (!controller.signal.aborted) setDetail(result.data);
      })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [endpoint, selection, revision]);

  const disk = detail?.disk;
  const profile = detail?.profile;
  const rows = detail ? [
    ['Created', date(detail.created_at)], ['Updated', date(detail.updated_at)],
    ...(disk ? [
      ['Capacity', `${disk.size_mb.toLocaleString('en-US')} MB`], ['Filesystem', disk.filesystem],
      ['Encryption', disk.encrypted == null ? 'Unavailable' : disk.encrypted ? 'Enabled' : 'Disabled'],
      ['Boot profiles', detail.profiles?.map(item => item.label).join(', ') || 'Unassigned'],
    ] : []),
    ...(profile ? [
      ['Kernel', profile.kernel ?? 'Unavailable'], ['Root device', profile.root_device ?? 'Unavailable'],
      ['Memory limit', profile.memory_limit_mb ? `${profile.memory_limit_mb} MB` : 'Not specified'],
      ['Network helper', profile.network_helper == null ? 'Unavailable' : profile.network_helper ? 'Enabled' : 'Disabled'],
      ...profile.devices.map(d => [`/dev/${d.slot}`, d.volume_label ?? detail.disks?.find(item => item.id === d.disk_id)?.label ?? 'Unavailable']),
    ] : []),
  ] : [];

  return (
    <Dialog open onOpenChange={open => { if (!open) close(); }}>
      <DialogContent className="vm-workspace rounded-[5px] max-h-[90dvh] overflow-y-auto border-white/10 bg-[#101216] text-white">
        <DialogHeader>
          <DialogTitle className="break-all pr-6">{disk?.label || profile?.label || 'Storage details'}</DialogTitle>
          <DialogDescription>{selection.key === 'disk_id' ? 'Local disk' : 'Boot profile'}</DialogDescription>
        </DialogHeader>
        {failed ? <p role="alert" className="text-sm text-amber-200">Details unavailable.
          <button type="button" onClick={() => setRevision(n => n + 1)} className="ml-3 text-sky-300">Retry</button>
        </p> : !detail ? <p role="status" className="text-sm text-zinc-400">Loading details…</p> : (
          <dl className="divide-y divide-white/10 text-sm">
            {rows.map(([name, value]) => <div key={name} className="flex justify-between gap-3 py-3">
              <dt className="shrink-0 text-zinc-400">{name}</dt><dd className="break-all text-right text-zinc-100">{value}</dd>
            </div>)}
          </dl>
        )}
      </DialogContent>
    </Dialog>
  );
}
