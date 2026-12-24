'use client';

import { useEffect, useId, useState } from 'react';
import Link from 'next/link';
import { ChevronDown, Plus, RefreshCw, SlidersHorizontal, Trash2 } from 'lucide-react';
import type { ServerData } from './types';
import type { NetworkInventory } from '@/lib/services/compute/providers/linode/network-handler';

type Resource = NetworkInventory['resources'][number];
type RuleSet = NonNullable<Resource['rules']>;
type Product = Resource['kind'];
const editLabel = {
  set_vpc_address: 'Change VPC address', order_private: 'Swap secondary slots',
  prefer_public: 'Prefer public routing', reapply_firewall: 'Reapply firewall',
  restore_firewall: 'Restore firewall assignment',
};
type Edit = keyof typeof editLabel;
type Intent = { product: Product; remove: boolean; item?: Resource; edit?: Edit };
type Preview = { ip: string; token: string };
const button = 'inline-flex items-center justify-center gap-1.5 rounded-md border border-white/15 px-3 py-2 text-xs font-medium text-sky-300 hover:bg-white/5 focus-visible:outline-sky-400 disabled:opacity-50';
const field = 'min-w-0 w-full rounded-md border border-white/15 bg-black/25 px-3 py-2 text-sm text-zinc-100 focus:border-sky-400 focus:outline-none [color-scheme:dark]';
const labels = {
  vpc: 'Regional VPC', vpc_link: 'VPC interface', vlan: 'VLAN interface',
  private_ipv4: 'Private IPv4', public_ipv4: 'Additional public IPv4', lb_node: 'Load balancer backend',
  firewall: 'Dedicated firewall', upgrade: 'Interface upgrade',
};
const warnings: Record<Product, string> = {
  vpc: 'The VPC is shared only with eligible machines in this account and region. Removing it also removes its subnet.',
  vpc_link: 'This adds or removes a secondary adapter. Verify guest network settings before starting the VM.',
  vlan: 'VLAN traffic bypasses cloud firewall rules. Secure the guest and verify its network configuration.',
  private_ipv4: 'A private address can be reachable by other machines in the region. Use a guest firewall.',
  public_ipv4: 'A new address may expose listening services. Released addresses cannot be recovered.',
  lb_node: 'The approved listener sends traffic to the private address. Removing this backend may interrupt requests.',
  firewall: 'The policy applies when the VM starts. Confirm your management source and recovery path first. Removing it can expose services.',
  upgrade: 'This conversion is irreversible. All profiles switch to instance networking and legacy private IPs become unavailable.',
};

function Rules({ value, change, port }: { value: RuleSet; change: (value: RuleSet) => void; port: number | null }) {
  return (
    <div className="space-y-4">
      <p className="text-sm text-zinc-300">
        Inbound defaults to drop. The first rule always allows TCP {port} from the verified management host.
        Add an allow rule for any other required source. Outbound defaults to allow.
      </p>
      {(['inbound', 'outbound'] as const).map(direction => {
        const rows = value[direction];
        const inbound = direction === 'inbound';
        function set(next: typeof rows) { change({ ...value, [direction]: next }); }
        return (
          <fieldset key={direction} className="space-y-2">
            <legend className="font-medium text-sm text-white">{inbound ? 'Inbound allows' : 'Outbound blocks'}</legend>
            <p>{inbound ? 'IPv4 CIDR sources. A /0 opens this port to everyone.' : 'Single IPv4 destinations (/32) on nonessential ports only.'}</p>
            {rows.map((row, i) => (
              <div key={i} className="grid grid-cols-[5.5rem_1fr_2.5rem] items-center gap-2 sm:grid-cols-[6rem_6rem_1fr_2.5rem]">
                <select aria-label={`${direction} protocol ${i + 1}`} className={field} value={row.protocol}
                  onChange={e => set(rows.map((item, n) => i === n ? { ...item, protocol: e.target.value === 'TCP' ? 'TCP' : 'UDP' } : item))}>
                  <option>TCP</option><option>UDP</option>
                </select>
                <input className={field} type="number" aria-label={`${direction} port ${i + 1}`} min={1} max={65535} required
                  value={row.port || ''} placeholder="Port" onChange={e => set(rows.map((item, n) => i === n ? { ...item, port: Number(e.target.value) } : item))} />
                <input className={`${field} col-span-2 row-start-2 sm:col-span-1 sm:row-auto`} required placeholder="192.0.2.10/32"
                  aria-label={`${direction} address ${i + 1}`} value={row.network}
                  onChange={e => set(rows.map((item, n) => i === n ? { ...item, network: e.target.value } : item))} />
                <button className={button} type="button" aria-label={`Remove ${direction} rule ${i + 1}`} onClick={() => set(rows.filter((_, n) => n !== i))}>
                  <Trash2 className="size-4" />
                </button>
              </div>
            ))}
            <button type="button" className={button} disabled={rows.length >= 16}
              onClick={() => set([...rows, { protocol: 'TCP', port: 0, network: '' }])}>
              <Plus className="size-3.5" />Add {direction} rule
            </button>
          </fieldset>
        );
      })}
    </div>
  );
}

function Changes({ server, data, post, busy }: {
  server: ServerData; data: NetworkInventory; busy: boolean;
  post: (body: Record<string, unknown>) => Promise<Preview | undefined>;
}) {
  const [intent, setIntent] = useState<Intent | null>(null);
  const [rules, setRules] = useState<RuleSet>({ inbound: [], outbound: [] });
  const [preview, setPreview] = useState<Preview | null>(null);
  const [name, setName] = useState('');
  const [ack, setAck] = useState(false);
  const [octet, setOctet] = useState(0);
  function reset() { setName(''); setAck(false); }
  function select(next: Intent) {
    setIntent(next); reset(); setRules(next.item?.rules ?? { inbound: [], outbound: [] }); setPreview(null); setOctet(0);
  }
  const ready = data.active && !data.pending && !busy;
  const available = (slot: Product) => data.included.includes(slot === 'vpc_link' ? 'vpc' : slot);
  const find = (slot: Product) => data.resources.find(row => row.kind === slot);
  const tools = data.editOptions;
  const nextFirst = tools?.first === 'vlan' ? 'vpc' : 'vlan';
  const vlan = find('vlan');
  const products: Product[] = ['vpc', 'vpc_link', 'vlan', 'private_ipv4', 'public_ipv4', 'lb_node', 'firewall', 'upgrade'];

  function reason(kind: Product) {
    if (!available(kind)) return 'No included allowance';
    if (kind === 'vpc' && data.network) return 'Existing regional VPC';
    if (kind === 'vpc_link' && !data.network) return 'Create a regional VPC first';
    if (kind === 'firewall' && !data.managementPort) return 'Operator recovery setup required';
    if (kind === 'lb_node' && !data.backendPort) return 'Approved listener required';
    if (kind === 'lb_node' && !find('private_ipv4')) return 'Requires a managed private IPv4';
    if (['upgrade', 'private_ipv4', 'public_ipv4'].includes(kind) && !data.legacy) return 'Requires boot-profile networking';
    if (kind === 'upgrade' && data.resources.length) return 'Remove managed resources first';
    return '';
  }

  function request({ item, product, remove, edit }: Intent) {
    const selected = item ? { key: item.key, revision: item.revision } : {};
    if (remove) return { action: 'remove', kind: product, ...selected };
    if (edit === 'set_vpc_address') return { action: edit, ...selected, host: octet, current: tools?.address };
    if (edit === 'order_private') return { action: edit, ...selected, first: nextFirst, vlanKey: vlan?.key, vlanRevision: vlan?.revision };
    if (edit) return { action: edit, ...selected };
    switch (product) {
      case 'vpc': return { action: 'create_vpc', block: octet };
      case 'vpc_link': return { action: 'attach_vpc', key: data.network?.key, revision: data.network?.revision };
      case 'vlan': return { action: 'attach_vlan', host: octet };
      case 'firewall': return { action: item ? 'edit_firewall' : 'create_firewall', ...selected, config: rules };
      case 'lb_node': return { action: 'add_backend' };
      case 'upgrade': return { action: 'upgrade', token: preview?.token };
      default: return { action: 'allocate', kind: product };
    }
  }

  if (intent) {
    const { product, remove, item, edit } = intent;
    const creating = !remove && !edit;
    const requiresPreview = product === 'upgrade' && !preview;
    return (
      <form className="space-y-4" onSubmit={event => {
        event.preventDefault();
        if (!ready || requiresPreview || !ack || name !== server.name) return;
        void post({ ...request(intent), name, acknowledged: true });
      }}>
        <h4 className="text-sm font-semibold text-zinc-100">{edit ? editLabel[edit] : remove ? 'Remove' : 'Configure'} · {labels[product]} {item?.address}</h4>
        <p className="rounded-md border border-amber-300/20 bg-amber-400/5 p-3 text-amber-200">
          {edit === 'order_private' ? `The public adapter stays in slot 1. Slot 2 will be ${nextFirst.toUpperCase()}. Update guest configuration tied to interface names before booting.` :
            edit === 'prefer_public' ? 'Keep the current public path and mark it as preferred. This will not move traffic onto a private interface.' :
            edit === 'set_vpc_address' ? 'The old private address will stop working. Update internal clients and any static configuration before starting the VM.' :
            edit === 'restore_firewall' ? 'Reconnect the previously approved firewall to this stopped server. Its inbound rules take effect on the next boot. Check your recovery access first.' :
            edit === 'reapply_firewall' ? 'This asks the network service to apply the verified active rules again. It does not edit those rules. VM changes will pause for three minutes.' :
            warnings[product]}
        </p>
        {edit === 'set_vpc_address' && tools?.address && (
          <label className="block">Current address · {tools.address}
            <span className="mt-2 flex flex-wrap items-center gap-2 font-mono">
              {tools.address.slice(0, tools.address.lastIndexOf('.') + 1)}
              <input type="number" required aria-label="New VPC host number" min={2} max={253} placeholder="2–253" className={field + ' max-w-28'}
                value={octet || ''} onChange={e => { setOctet(Number(e.target.value)); reset(); }} />
              /24
            </span>
          </label>
        )}
        {creating && product === 'firewall' && <Rules port={data.managementPort} value={rules} change={r => { reset(); setRules(r); }} />}
        {creating && (product === 'vpc' || product === 'vlan') && (
          <label className="block">
            {product === 'vpc' ? 'Subnet number (0–255)' : 'VLAN host number (2–253)'}
            <div className="mt-2 flex items-center gap-2 font-mono text-zinc-200">
              {product === 'vpc' ? '10.89.' : '172.27.0.'}
              <input aria-label="Address octet" type="number" required className={field + ' max-w-24'}
                min={product === 'vpc' ? 0 : 2} max={product === 'vpc' ? 255 : 253} value={octet}
                onChange={e => { setOctet(Number(e.target.value)); reset(); }} />
              {product === 'vpc' ? '.0/24' : '/24'}
            </div>
          </label>
        )}
        {creating && product === 'vpc_link' && <p>Regional subnet · {data.network?.cidr}</p>}
        {creating && product === 'lb_node' && <p>Approved backend · {find('private_ipv4')?.address}:{data.backendPort}</p>}
        {requiresPreview && <button className={button} type="button" disabled={busy}
          onClick={async () => setPreview(await post({ action: 'preview' }) ?? null)}>Preview upgrade</button>}
        {preview && <p>Verified preview · One public interface retaining {preview.ip} with the IPv4 default route.</p>}
        {!requiresPreview && <>
          <label className="block">Type <strong className="text-zinc-100">{server.name}</strong> to confirm
            <input className={field + ' mt-1'} autoComplete="off" required value={name} onChange={e => setName(e.target.value)} />
          </label>
          <label className="flex items-start gap-2">
            <input type="checkbox" checked={ack} required className="mt-1" onChange={e => setAck(e.target.checked)} />
            I understand the connectivity impact and have verified an alternate way to reach this server.
          </label>
        </>}
        <div className="flex flex-wrap gap-2">
          {!requiresPreview && <button type="submit" disabled={!ready || !ack || name !== server.name} className={button}>
            {busy ? 'Verifying…' : remove ? 'Confirm removal' : 'Apply change'}
          </button>}
          <button type="button" disabled={busy} className={button} onClick={() => setIntent(null)}>Cancel</button>
        </div>
      </form>
    );
  }

  return (
    <>
      <p>Changes use operator-included allowances only. Remove managed attachments before deleting or moving this VM.</p>
      <Link className="inline-flex text-sky-300 hover:underline" href={'/dashboard/services/firewall/' + server.id}>
        Manage firewall rules and versions →
      </Link>
      <p>Associated load balancers · <span className="text-zinc-100">{data.loadBalancers ?? 'Unavailable'}</span></p>
      {data.pending && <p className="text-amber-200">A managed change is pending or requires operator review.</p>}
      {!data.active && <p className="text-amber-200">Stop the server and refresh before changing networking.</p>}
      <ul className="divide-y divide-white/10">
        {products.map(kind => {
          const row = find(kind);
          const blocked = reason(kind);
          return (
            <li className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3" key={kind}>
              <div>
                <p className="font-medium text-zinc-100">{labels[kind]}</p>
                <p className="mt-0.5">{row ? [row.state, row.address].filter(Boolean).join(' · ') :
                  blocked || (kind === 'vpc_link' ? data.network?.cidr : 'Included · subject to eligibility')}</p>
                {row && kind === 'vlan' && <p>VLAN addresses are immutable. Detach and reattach to change the address.</p>}
                {row && kind === 'firewall' && blocked && <p>Editing and reapplying are unavailable · {blocked}</p>}
                {row && kind === 'firewall' && data.reapplyReason && <p>Reapply unavailable · {data.reapplyReason}</p>}
              </div>
              <div className="flex flex-wrap gap-2">
                {row && row.state === 'active' && (
                  <button className={button} type="button" disabled={!ready} onClick={() => select({ product: kind, item: row, remove: true })}>Remove</button>
                )}
                {!blocked && (!row || (kind === 'firewall' && row.rules)) && (
                  <button className={button} type="button" disabled={!ready}
                    aria-label={'Configure ' + labels[kind]}
                    onClick={() => select({ product: kind, item: row, remove: false })}>{row ? 'Edit rules' : 'Configure'}</button>
                )}
                {kind === 'firewall' && row && !blocked && data.restoreAvailable && (
                  <button className={button} type="button" disabled={!ready}
                    onClick={() => select({ product: kind, item: row, remove: false, edit: 'restore_firewall' })}>
                    Restore firewall assignment
                  </button>
                )}
                {kind === 'firewall' && row?.rules && !blocked && !data.reapplyReason && (
                  <button className={button} type="button" disabled={!ready}
                    onClick={() => select({ product: kind, item: row, remove: false, edit: 'reapply_firewall' })}>
                    Reapply firewall
                  </button>
                )}
              </div>
              {row && kind === 'vpc_link' && tools && (
                <div className="mt-2 w-full space-y-2 rounded-lg bg-black/20 p-3">
                  {tools.address && <p>Private IPv4 · <span className="font-mono text-zinc-100">{tools.address}</span></p>}
                  {tools.reason ? <p>{tools.reason}</p> :
                    <button className={button} type="button" disabled={!ready} onClick={() => select({
                      product: kind, item: row, remove: false, edit: 'set_vpc_address',
                    })}>Change VPC address</button>}
                  {tools.pinReason ? tools.pinReason !== tools.reason && <p>{tools.pinReason}</p> :
                    <button className={button} type="button" disabled={!ready} onClick={() => select({
                      product: kind, item: row, remove: false, edit: 'prefer_public',
                    })}>Prefer public routing</button>}
                  {tools.orderReason ? tools.orderReason !== tools.reason && <p>{tools.orderReason}</p> :
                    <button className={button} type="button" disabled={!ready} onClick={() => select({
                      product: kind, item: row, remove: false, edit: 'order_private',
                    })}>Swap secondary slots</button>}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}

function Editor({ server }: { server: ServerData }) {
  const [revision, setRevision] = useState(0);
  const [data, setData] = useState<NetworkInventory | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const path = `/api/services/compute/vms/${server.id}/network-resources`;
  useEffect(() => {
    const controller = new AbortController();
    fetch(path, { signal: controller.signal, cache: 'no-store' }).then(async response => {
      const result = await response.json();
      if (!response.ok || !result.data) throw new Error(result.message);
      if (!controller.signal.aborted) setData(result.data);
    }).catch(e => { if (!controller.signal.aborted) setMessage(e.message || 'Unable to check this server.'); });
    return () => controller.abort();
  }, [path, revision]);

  function refresh(note: string) { setMessage(note); setData(null); setRevision(n => n + 1); }

  async function post(body: Record<string, unknown>): Promise<Preview | undefined> {
    setBusy(true); setMessage('');
    try {
      const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const result = await response.json();
      if (!response.ok) {
        if (response.status >= 500) refresh(result.message || 'Change not confirmed. Check the inventory before retrying.');
        else setMessage(result.message || 'Cannot apply this change.');
        return;
      }
      if (body.action === 'preview') return result.data;
      if (result.data?.pending) {
        refresh('Firewall reapplication requested. Completion is pending. Allow three minutes before further VM changes.');
        return;
      }
      refresh('Change confirmed. Refresh the network panels for updated addresses and policy details.');
    } catch {
      refresh('Change not confirmed. Verify the inventory before trying again.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-3 border-t border-white/10 p-4 text-[13px] leading-5 text-zinc-400">
      {message && <p role="status" className="text-zinc-200">{message}</p>}
      {!data && !message && <p>Verifying network eligibility…</p>}
      {(data || message) && <button className={button} type="button" disabled={busy} onClick={() => refresh('')}>
        <RefreshCw className="size-3" />Refresh assignments</button>}
      {data && <Changes server={server} data={data} busy={busy} post={post} />}
    </div>
  );
}

export function VpsNetworkManager({ server }: { server: ServerData }) {
  const [open, setOpen] = useState(false);
  const panel = useId();
  if (server.provider !== 'linode') return null;
  return (
    <section className="vm-panel">
      <button type="button" aria-expanded={open} aria-controls={panel} onClick={() => setOpen(v => !v)}
        className="flex w-full items-center gap-3 rounded-lg p-4 text-left text-sm font-semibold text-zinc-100 focus-visible:outline-sky-400">
        <SlidersHorizontal className="size-4 text-sky-300" />
        <span className="flex-1">Manage network resources</span>
        <ChevronDown className={`size-4 text-zinc-400 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      <div id={panel} hidden={!open}>{open && <Editor key={server.id} server={server} />}</div>
    </section>
  );
}
