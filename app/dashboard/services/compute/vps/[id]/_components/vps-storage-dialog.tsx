'use client';

import { useState, type FormEvent } from 'react';
import { Loader2 } from 'lucide-react';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import type { StorageAction, StorageCommand } from '@/lib/services/compute/providers/linode/storage-actions';
import type { StorageInventory } from '@/lib/services/compute/providers/linode/storage';

type Disk = StorageInventory['disks'][number];
type Profile = StorageInventory['profiles'][number];
type Volume = NonNullable<StorageInventory['block_storage']>['items'][number];
export type StorageSelection =
  | { action: 'disk.create' | 'volume.create' | 'rescue.boot' }
  | { action: 'volume.attach' | 'volume.detach' | 'volume.delete'; target: Volume }
  | { action: 'disk.rename' | 'disk.grow' | 'disk.clone' | 'disk.delete' | 'disk.password'; target: Disk }
  | { action: 'profile.create'; source?: Profile }
  | { action: 'profile.rename' | 'profile.boot' | 'profile.delete' | 'profile.update'; target: Profile };

const titles: Record<StorageAction, string> = {
  'disk.create': 'Create disk', 'disk.grow': 'Grow disk', 'disk.clone': 'Clone disk',
  'disk.rename': 'Rename disk', 'disk.delete': 'Delete disk', 'profile.create': 'Create boot profile',
  'profile.rename': 'Rename boot profile', 'profile.boot': 'Boot with profile', 'profile.delete': 'Delete boot profile',
  'rescue.boot': 'Boot into rescue mode',
  'disk.password': 'Reset disk password', 'profile.update': 'Update boot profile',
  'volume.create': 'Create volume', 'volume.attach': 'Attach volume', 'volume.detach': 'Detach volume',
  'volume.delete': 'Delete volume',
};
const guidance: Record<StorageAction, string> = {
  'disk.create': 'This creates a blank ext4 disk using space already included in your plan. Add it to a boot profile to use it.',
  'disk.grow': 'Enter the new total size. Back up your data first. You cannot shrink the disk here.',
  'disk.clone': 'This copies the entire disk to a new disk on this server. The copy shares the same storage capacity.',
  'disk.rename': 'Only the displayed disk label changes.',
  'disk.delete': 'All data on this disk will be permanently erased.',
  'profile.create': 'Choose a disk with a bootable OS. This profile uses the public network and takes effect only when you boot with it.',
  'profile.rename': 'Only the displayed profile label changes.',
  'profile.boot': 'The server will start with the devices and kernel in this profile. Check your system disk before starting.',
  'profile.delete': 'This permanently removes the boot profile. Its disks remain on the server.',
  'rescue.boot': 'Start the temporary Finnix recovery system. Your selected local disks will be available but unmounted. This does not repair or format them.',
  'disk.password': 'Set a new root password for the OS on this disk. It must contain a supported Linux installation. This does not enable remote password login.',
  'profile.update': 'Replace this profile’s local disk assignments and kernel. Disks remain intact. Check the new boot disk before saving.',
  'volume.create': 'This creates a separate volume using your platform-funded allowance. It will be detached until you choose a boot profile. Detached volumes still count toward your limit.',
  'volume.attach': 'The volume will be assigned to this profile. Mount the correct filesystem inside the operating system before using it.',
  'volume.detach': 'Detach this volume from this server. Its data and allowance usage remain. Remove any automatic mount entries before detaching.',
  'volume.delete': 'Permanently erase this detached volume and all of its data. This cannot be undone. Space returns to your allowance only after removal is verified.',
};

const field = 'mt-1.5 w-full rounded-md border border-white/15 bg-[#0c0d11] px-3 py-2.5 text-sm text-white outline-none focus:border-[#0095ff]';
const caption = 'block text-xs font-medium text-white/70';
const mb = (size: number) => `${size.toLocaleString('en-US')} MB`;

function buildCommand(selection: StorageSelection, form: FormData, recoveryDisks: number[]): StorageCommand {
  const label = String(form.get('label') ?? '').trim();
  const size_mb = Number(form.get('size'));
  const expected_label = String(form.get('expected_label') ?? '');
  const { action } = selection;
  const devices = () => ({
    root_disk_id: Number(form.get('root')),
    kernel: form.get('kernel') === 'latest' ? 'latest' as const : 'distribution' as const,
    ...(form.get('data') ? { data_disk_id: Number(form.get('data')) } : {}),
    ...(form.get('swap') ? { swap_disk_id: Number(form.get('swap')) } : {}),
  });
  switch (action) {
    case 'rescue.boot': return { action, disk_ids: recoveryDisks, console_acknowledged: true, confirm: true };
    case 'disk.create': return { action, label, size_mb, confirm: true };
    case 'disk.grow': return { action, disk_id: selection.target.id, size_mb, confirm: true };
    case 'disk.rename': return { action, disk_id: selection.target.id, label, confirm: true };
    case 'disk.clone': return { action, disk_id: selection.target.id, confirm: true };
    case 'disk.delete': return { action, disk_id: selection.target.id, expected_label, confirm: true };
    case 'profile.rename': return { action, profile_id: selection.target.id, label, confirm: true };
    case 'profile.boot': return { action, profile_id: selection.target.id, confirm: true };
    case 'profile.delete': return { action, profile_id: selection.target.id, expected_label, confirm: true };
    case 'profile.create': return { action, label, confirm: true, ...devices() };
    case 'profile.update': return { action, profile_id: selection.target.id, expected_label: selection.target.label, confirm: true, ...devices() };
    case 'disk.password': return { action, disk_id: selection.target.id, password: String(form.get('password')), confirm: true };
    case 'volume.create': return { action, label, size_gb: Number(form.get('gb')), platform_funded: true, confirm: true };
    case 'volume.attach': return { action, volume_id: selection.target.id, profile_id: Number(form.get('profile')), confirm: true };
    case 'volume.detach': return { action, volume_id: selection.target.id, expected_label, confirm: true };
    case 'volume.delete': return { action, volume_id: selection.target.id, expected_label, confirm: true };
  }
}

export function VpsStorageDialog({ selection, inventory, serverName, onClose, onSubmit }: {
  selection: StorageSelection;
  inventory: StorageInventory;
  serverName: string;
  onClose: () => void;
  onSubmit: (command: StorageCommand) => Promise<void>;
}) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const source = selection.action === 'profile.update' ? selection.target
    : selection.action === 'profile.create' ? selection.source : null;
  const initialRoot = String(source?.devices.find(d => d.slot === 'sda')?.disk_id ?? '');
  const [root, setRoot] = useState(initialRoot);
  const initialDisks = source?.devices.filter(d => d.slot !== 'sda').map(d => d.disk_id) ?? [];
  const [recoveryDisks, setRecoveryDisks] = useState<number[]>([]);
  const [consoleAcknowledged, setConsoleAcknowledged] = useState(false);
  const { action } = selection;
  const target = 'target' in selection ? selection.target : null;
  const deleting = action.endsWith('.delete') || action === 'volume.detach';
  const current = action === 'disk.grow' ? selection.target.size_mb : 0;
  const maximum = current + inventory.unallocated_mb;
  const confirmed = deleting ? confirmation === target?.label : confirmation === 'yes';
  const ready = confirmed && (action !== 'rescue.boot' || (
    consoleAcknowledged && !!inventory.rescue_network && !inventory.read_only_reason &&
    recoveryDisks.length > 0 && recoveryDisks.length <= 7 &&
    recoveryDisks.every(id => inventory.disks.some(disk => disk.id === id && disk.status === 'ready'))
  ));
  const roots = inventory.disks.filter(d => ['ext3', 'ext4'].includes(d.filesystem));
  const data = inventory.disks.filter(d => String(d.id) !== root && ['ext3', 'ext4', 'raw'].includes(d.filesystem));
  const swaps = inventory.disks.filter(d => d.filesystem === 'swap');
  const option = (d: Disk) => <option key={d.id} value={d.id}>{d.label} · {mb(d.size_mb)}</option>;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready || submitting) return;
    const form = new FormData(event.currentTarget);
    const label = form.get('label');
    if (action === 'volume.create' && !/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,31}$/.test(String(label).trim())) {
      setError('Start with a letter or number. Use up to 32 letters, numbers, spaces, underscores, dots or hyphens.');
      return;
    }
    if (action === 'disk.password' && (form.get('password') !== form.get('repeat') ||
        !/^(?=.*[A-Za-z])(?=.*\d)(?=.*[^A-Za-z0-9\s]).{11,128}$/.test(String(form.get('password'))))) {
      setError('Enter matching passwords with 11–128 characters, including a letter, number and symbol.');
      return;
    }
    if (label != null && !/^[\p{L}\p{N} ._()+-]{1,48}$/u.test(String(label).trim())) {
      setError('Use 1–48 letters, numbers, spaces, dots, underscores, parentheses, plus signs or hyphens.');
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      await onSubmit(buildCommand(selection, form, recoveryDisks));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to confirm this change. Refresh before trying again.');
      setConfirmation('');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !submitting) onClose(); }}>
      <DialogContent className="vm-workspace rounded-[5px] max-h-[90dvh] overflow-y-auto border-white/10 bg-[#111216] text-white">
        <DialogHeader>
          <p className="mb-1 break-words pr-6 font-mono text-[11px] text-white/55">{serverName}</p>
          <DialogTitle className="break-words">{titles[action]}{target ? ` · ${target.label}` : ''}</DialogTitle>
          <DialogDescription className="text-sm leading-relaxed text-white/60">{guidance[action]}</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-5">
          <fieldset disabled={submitting} className="min-w-0 space-y-4">
            {(action.endsWith('.create') || action.endsWith('.rename')) && (
              <label className={caption}>Label
                <input name="label" className={field} required maxLength={action === 'volume.create' ? 32 : 48} defaultValue={target?.label} autoComplete="off" />
              </label>
            )}
            {(action === 'disk.create' || action === 'disk.grow') && (
              <label className={caption}>Total size in MB
                <input className={field} type="number" name="size" min={current + 1} max={maximum} step={1} required />
                <span className="mt-2 block text-white/50">{current ? `Currently ${mb(current)} · ` : ''}Maximum {mb(maximum)}</span>
              </label>
            )}
            {action === 'volume.create' && inventory.block_storage && (
              <label className={caption}>Capacity in GB
                <input name="gb" type="number" className={field} required min={10} max={Math.min(16384, inventory.block_storage.available_gb)} step={1}/>
                <span className="mt-2 block text-white/60">10–{Math.min(16384, inventory.block_storage.available_gb)} GB · {inventory.block_storage.region}</span>
              </label>
            )}
            {action === 'volume.attach' && (
              <label className={caption}>Boot profile
                <select name="profile" className={field} required>
                  <option value="">Choose a profile</option>
                  {inventory.profiles.filter(profile => profile.can_attach).map(profile => (
                    <option key={profile.id} value={profile.id}>{profile.label}</option>
                  ))}
                </select>
              </label>
            )}
            {action === 'volume.delete' && (
              <p className="rounded-md border border-red-400/20 bg-red-400/5 p-3 text-sm text-red-200">
                {selection.target.size_gb} GB · {inventory.block_storage?.region} · Detached
              </p>
            )}
            {action === 'disk.password' && <>
              <label className={caption}>New root password
                <input type="password" name="password" className={field} autoComplete="new-password" required minLength={11} maxLength={128}/>
              </label>
              <p className="text-xs text-zinc-400">Use 11–128 characters with a letter, number and symbol. Save it securely before submitting.</p>
              <label className={caption}>Repeat password
                <input type="password" name="repeat" className={field} autoComplete="new-password" required minLength={11} maxLength={128}/>
              </label>
            </>}
            {(action === 'profile.create' || action === 'profile.update') && (
              <>
                <label className={caption}>System disk · /dev/sda
                  <select required className={field} name="root" value={root} onChange={e => setRoot(e.target.value)}>
                    <option value="">Choose a bootable disk</option>{roots.map(option)}
                  </select>
                </label>
                <label className={caption}>Kernel
                  <select name="kernel" className={field} defaultValue={source?.kernel === 'Latest 64-bit' ? 'latest' : 'distribution'}>
                    <option value="distribution">GRUB 2 · distribution kernel</option>
                    <option value="latest">Latest 64-bit kernel</option>
                  </select>
                </label>
                {data.length > 0 && <label className={caption}>Data disk
                  <select key={root} className={field} name="data" defaultValue={data.find(d => initialDisks.includes(d.id))?.id ?? ''}><option value="">None</option>{data.map(option)}</select>
                </label>}
                {swaps.length > 0 && <label className={caption}>Swap disk
                  <select className={field} name="swap" defaultValue={swaps.find(d => initialDisks.includes(d.id))?.id ?? ''}><option value="">None</option>{swaps.map(option)}</select>
                </label>}
              </>
            )}
            {action === 'disk.clone' && (
              <p className="text-sm text-white/70">Space required · {mb(selection.target.size_mb)}</p>
            )}
            {action === 'profile.boot' && (
              <p className="text-sm text-white/70">{selection.target.kernel} · {selection.target.root_device}</p>
            )}
            {action === 'rescue.boot' && (
              <>
                <div className="space-y-2">
                  <p className={caption}>Choose up to seven disks in device order</p>
                  <p className="text-xs text-white/55">The first selection becomes /dev/sda. Finnix reserves /dev/sdh.</p>
                  <div className="max-h-48 divide-y divide-white/10 overflow-y-auto rounded-md border border-white/10">
                    {inventory.disks.map(disk => {
                      const index = recoveryDisks.indexOf(disk.id);
                      return (
                        <label key={disk.id} className="flex cursor-pointer items-center gap-3 p-3 text-sm hover:bg-white/[0.04]">
                          <input type="checkbox" className="size-4 shrink-0 accent-[#0095ff]" checked={index >= 0}
                            disabled={disk.status !== 'ready' || (index < 0 && recoveryDisks.length >= 7)}
                            onChange={event => {
                              setRecoveryDisks(event.target.checked
                                ? [...recoveryDisks, disk.id] : recoveryDisks.filter(id => id !== disk.id));
                              setConfirmation('');
                            }} />
                          <span className="min-w-0 flex-1 break-all">{disk.label}
                            <span className="block text-xs text-white/50">{mb(disk.size_mb)} · {disk.filesystem}</span>
                          </span>
                          {index >= 0 && <span className="font-mono text-xs text-[#6cc4ff]">/dev/sd{'abcdefg'[index]}</span>}
                        </label>
                      );
                    })}
                  </div>
                </div>
                <div className="space-y-2 rounded-md border border-amber-400/20 bg-amber-400/5 p-3 text-xs leading-relaxed text-amber-100">
                  <p>{inventory.rescue_network === 'public' ? 'Rescue mode assigns a public IP address.'
                    : 'Rescue mode retains the existing network interfaces and settings.'} SSH is disabled by default.</p>
                  <p>Check for the Finnix prompt in the console. Running status alone confirms only that the server is powered on.</p>
                  <p>To return, unmount any disks you mounted, stop the server and boot a normal profile.
                    {!inventory.profiles.some(p => p.bootable) && ' No supported boot profile is listed. You may need support to return to your OS.'}</p>
                </div>
                <label className="flex items-start gap-2.5 text-sm text-white/75">
                  <input type="checkbox" required className="mt-0.5 size-4 shrink-0 accent-[#0095ff]" checked={consoleAcknowledged}
                    onChange={event => setConsoleAcknowledged(event.target.checked)} />
                  I understand that console access is required and has not been verified.
                </label>
              </>
            )}
            {deleting ? (
              <label className={caption}>Type <strong className="break-all text-red-300">{target?.label}</strong> to confirm {action === 'volume.detach' ? 'detachment' : 'deletion'}
                <input name="expected_label" required autoComplete="off" className={field}
                  value={confirmation} onChange={event => setConfirmation(event.target.value)} />
              </label>
            ) : (
              <label className="flex items-center gap-2.5 text-sm text-white/75">
                <input type="checkbox" required checked={confirmed} className="size-4 accent-[#0095ff]"
                  onChange={event => setConfirmation(event.target.checked ? 'yes' : '')} />
                {action === 'volume.create' ? 'Use my funded allowance to create this volume.' : `I confirm this change on ${serverName}.`}
              </label>
            )}
          </fieldset>
          {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
          <DialogFooter>
            <button type="button" disabled={submitting} onClick={onClose} className="rounded-md px-4 py-2 text-sm text-white/70 hover:bg-white/5">Cancel</button>
            <button type="submit" disabled={!ready || submitting}
              className={`inline-flex items-center justify-center gap-2 rounded-md px-4 py-2 text-sm font-medium disabled:opacity-40 ${deleting ? 'bg-red-600 text-white' : 'bg-[#0095ff] text-black'}`}>
              {submitting && <Loader2 className="size-4 animate-spin" />}{titles[action]}
            </button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
