'use client';

import { useRef, useState } from 'react';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import type { PrivateDetail, PrivateInventory } from '@/lib/services/networking/networks/service';

export type Host = PrivateInventory['servers'][number];
export type Segment = NonNullable<PrivateDetail['network']>['subnets'][number];

const instructions = {
  create_vpc: ['Create VPC', 'Reserve 10.89.0.0/16 for this VPC and create its first /24 subnet. The server is attached separately.'],
  rename_vpc: ['Rename VPC', 'This changes the network label for every member in this region.'],
  expand_vpc: ['Expand address pool', 'Expand the VPC to 10.89.0.0/16. The primary subnet stays unchanged. This cannot be undone here. Detach every server first.'],
  add_subnet: ['Add subnet', 'Reserve another /24 in the VPC. All members must use addresses in their own subnet.'],
  rename_subnet: ['Rename subnet', 'Update the subnet label without changing its address range.'],
  remove_subnet: ['Delete subnet', 'Permanently delete this empty subnet and release its address range.'],
  delete_vpc: ['Delete VPC', 'Permanently delete the VPC and primary subnet. All servers must be detached first.'],
  attach_vpc: ['Attach VPC', 'Add a secondary adapter with an automatically assigned address. Verify your guest networking before boot.'],
  detach_vpc: ['Detach VPC', 'Remove the secondary adapter and release its private IP. Existing clients may lose connectivity.'],
  attach_vlan: ['Join VLAN', 'Join the included private group in this region. VLAN traffic bypasses cloud firewall rules. Protect the guest and avoid duplicate addresses.'],
  detach_vlan: ['Leave VLAN', 'Remove the VLAN adapter. The group is automatically retired when its last member leaves.'],
  set_vpc_address: ['Change VPC address', 'The old address will stop working. Update applications and any static guest configuration.'],
  order_private: ['Reorder adapters', 'Swap only the secondary VPC and VLAN slots. Update guest interface names if required. The public adapter stays first.'],
  prefer_public: ['Prefer public route', 'Set the existing public adapter as the preferred IPv4 route and preserve the IPv6 route.'],
  upgrade: ['Upgrade interfaces', 'Permanently move from boot profile networking to server interfaces. Legacy private IP management will no longer be available.'],
} as const;

export type Intent = { action: keyof typeof instructions; segment?: Segment };
export const field = 'min-w-0 max-w-full rounded-[3px] border border-white/15 bg-[#0e1014] px-3 py-2 text-[13px] text-zinc-100 disabled:opacity-60';
export const endpoint = '/api/services/networking/networks';
const control = field + ' mt-2 w-full';
const caption = 'block text-[13px] font-medium text-zinc-200';
const select = (item: { key: string; revision: string }) => ({ key: item.key, revision: item.revision });

export async function received<T>(response: Response): Promise<T> {
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.data) throw new Error(result?.message || 'Unable to confirm the request. Refresh the inventory.');
  return result.data as T;
}

export function Change({ vm, data, machines, intent, close, done }: {
  vm: Host; data: PrivateDetail; machines: Host[]; intent: Intent;
  close: () => void; done: (message: string) => void;
}) {
  const { segment, action } = intent;
  const [title, warning] = instructions[action];
  const vpc = data.network;
  const [name, setName] = useState('');
  const [label, setLabel] = useState(action === 'rename_vpc' ? vpc?.label ?? '' :
    action === 'rename_subnet' ? segment?.label ?? '' : '');
  const [subnet, setSubnet] = useState(segment?.key ?? vpc?.subnets[0]?.key ?? '');
  const firstOpen = Array.from({ length: 256 }, (_, i) => i).find(i => !vpc?.subnets.some(s => s.cidr === `10.89.${i}.0/24`));
  const [number, setNumber] = useState(action === 'add_subnet' ? String(firstOpen ?? '') : action === 'create_vpc' ? '0' : '');
  const [acknowledged, setAcknowledged] = useState(false);
  const [preview, setPreview] = useState<{ token: string; ip: string } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const needLabel = ['rename_vpc', 'rename_subnet', 'create_vpc', 'add_subnet'].includes(action);
  const block = action === 'create_vpc' || action === 'add_subnet';
  const octet = block || action === 'set_vpc_address' || action === 'attach_vlan';
  const valid = /^\d{1,3}$/.test(number) && Number(number) >= (block ? 0 : 2) && Number(number) <= (block ? 255 : 253);
  const prefix = block ? '10.89.' : action === 'attach_vlan' ? '172.27.0.' :
    data.edits?.address?.split('.').slice(0, 3).join('.') + '.';
  const conflict = action === 'add_subnet' ? vpc?.subnets.some(s => s.cidr === `10.89.${Number(number)}.0/24`)
    : action === 'attach_vlan' ? machines.some(host => host.region === vm.region && host.vlan?.group === data.vlanGroup &&
      host.vlan?.address === `172.27.0.${Number(number)}/24`)
    : action === 'set_vpc_address' && data.edits?.address === prefix + Number(number);
  const previewing = action === 'upgrade' && !preview;
  const permitted = !busy && name === data.name && acknowledged && !error &&
    (!needLabel || /^[A-Za-z0-9][A-Za-z0-9-]{0,30}[A-Za-z0-9]$/.test(label)) &&
    (!octet || (valid && !conflict)) && (action !== 'attach_vpc' || !!subnet);

  function command() {
    switch (action) {
      case 'create_vpc': return { action, block: Number(number), label, pool: true };
      case 'rename_vpc': return { action, ...select(vpc!), label };
      case 'expand_vpc': return { action, ...select(vpc!) };
      case 'rename_subnet': return { action, ...select(vpc!), subnet: segment!.key, label };
      case 'remove_subnet': return { action, ...select(vpc!), subnet: segment!.key };
      case 'add_subnet': return { action, ...select(vpc!), label, block: Number(number) };
      case 'delete_vpc': return { action: 'remove', kind: 'vpc', ...select(vpc!) };
      case 'attach_vpc': return { action, ...select(vpc!), subnet };
      case 'detach_vpc': return { action: 'remove', kind: 'vpc_link', ...select(data.link!) };
      case 'attach_vlan': return { action, host: Number(number) };
      case 'detach_vlan': return { action: 'remove', kind: 'vlan', ...select(data.vlan!) };
      case 'set_vpc_address': return { action, current: data.edits?.address, host: Number(number), ...select(data.link!) };
      case 'order_private': return { action, first: data.edits?.first === 'vpc' ? 'vlan' : 'vpc', ...select(data.link!),
        vlanKey: data.vlan!.key, vlanRevision: data.vlan!.revision };
      case 'prefer_public': return { action, ...select(data.link!) };
      case 'upgrade': return { action, token: preview!.token };
    }
  }

  async function submit() {
    if (sending.current || error || (!previewing && !permitted)) return;
    sending.current = true;
    setBusy(true);
    try {
      const response = await fetch(endpoint + '/' + vm.id, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(previewing ? { action: 'preview' } : { ...command(), name, acknowledged }),
      });
      if (previewing) {
        const result = await received<{ token: string; ip: string }>(response);
        if (!result.token || !result.ip) throw new Error('Could not verify public access.');
        setPreview(result);
      } else {
        const result = await received<{ confirmed: boolean }>(response);
        if (!result.confirmed) throw new Error('Change is pending. Refresh before retrying.');
        done(title + ' · confirmed for ' + vm.name);
      }
    } catch (e) {
      setError(e instanceof Error && !(e instanceof TypeError) ? e.message : 'Change not confirmed. Refresh before retrying.');
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !sending.current) close(); }}>
    <DialogContent className="vm-workspace max-h-[90dvh] overflow-y-auto rounded-[5px] border-white/10 bg-[#111216] text-white">
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription className="break-words text-zinc-400">{vm.name} · {vm.regionName}
          {vpc && action.includes('vpc') ? ' · ' + vpc.label : ''}{segment ? ' · ' + segment.label + ' (' + segment.cidr + ')' : ''}
        </DialogDescription>
      </DialogHeader>
      <form className="min-w-0 space-y-4" onSubmit={event => { event.preventDefault(); void submit(); }}>
        <p className="rounded-sm border border-amber-500/20 bg-amber-500/5 p-3 text-[13px] leading-5 text-amber-200">{warning}</p>
        {needLabel && <label className={caption}>Network label
          <input className={control} maxLength={32} required value={label} onChange={e => setLabel(e.target.value)} />
          <span className="mt-1 block text-xs text-zinc-400">Use 2–32 letters, digits or internal hyphens.</span>
        </label>}
        {block || octet ? <div className={caption}>
          <label htmlFor="private-block">{block ? 'Subnet block' : 'Host number'}</label>
          <div className="mt-2 flex flex-wrap items-center gap-1.5 font-mono">
            <span>{prefix}</span>
            <input id="private-block" inputMode="numeric" required className={field + ' w-20'} maxLength={3} value={number}
              onChange={e => setNumber(e.target.value)} />
            <span>{block ? '.0/24' : '/24'}</span>
          </div>
          <p className="mt-1 text-xs text-zinc-400">{block ? 'Choose a block from 0 to 255.' : 'Choose a host from 2 to 253.'}</p>
          {valid && conflict && <p className="mt-1 text-xs text-amber-300">That address is already assigned.</p>}
        </div> : null}
        {action === 'attach_vpc' && <>
          <label className={caption}>Subnet
            <select className={control} value={subnet} onChange={e => setSubnet(e.target.value)}>
              {vpc?.subnets.map(net => <option key={net.key} value={net.key}>{net.label} · {net.cidr}</option>)}
            </select>
          </label>
          <p className="text-xs text-zinc-400">{data.legacy ? 'Uses boot profile networking.'
            : data.vpcFirewall === 'dedicated' ? 'The dedicated VPC firewall must be verified before attachment.'
            : 'An approved default VPC firewall is required. An attachment without protection will be rejected.'}</p>
        </>}
        {preview && <p className="text-sm text-zinc-300">The preview preserves the public address {preview.ip}.</p>}
        {!previewing && <>
          <label className={caption}>Enter the server name <strong className="break-all">{vm.name}</strong>
            <input className={control} autoComplete="off" value={name} required onChange={e => setName(e.target.value)} />
          </label>
          <label className="flex items-center gap-2 text-sm text-zinc-300">
            <input type="checkbox" checked={acknowledged} onChange={e => setAcknowledged(e.target.checked)} />
            I understand the impact of this network change.
          </label>
        </>}
        {error && <p role="alert" className="text-sm text-amber-200">{error} Close this window to refresh.</p>}
        <DialogFooter>
          <button className="vm-command" type="button" disabled={busy} onClick={close}>Cancel</button>
          <button type="submit" className="vm-command vm-command-primary" disabled={busy || !!error || (!previewing && !permitted)}>
            {busy ? 'Checking…' : previewing ? 'Preview upgrade' : 'Confirm ' + title.toLowerCase()}
          </button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
