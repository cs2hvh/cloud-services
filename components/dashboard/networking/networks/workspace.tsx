'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import type { PrivateDetail, PrivateInventory } from '@/lib/services/networking/networks/service';
import { Change, endpoint, field, received, type Host, type Intent } from './change';

type Mode = 'VPCs' | 'VLANs' | 'Interfaces';
type Pick = (intent: Intent) => void;
const action = 'inline-flex min-h-9 items-center justify-center rounded-[3px] border border-white/15 px-3 py-2 text-xs font-medium text-zinc-200 transition-colors hover:bg-white/[.05] disabled:cursor-not-allowed disabled:opacity-40';
const accent = 'text-[13px] font-medium text-[#58b8ff] hover:underline';
const muted = 'text-[13px] leading-5 text-zinc-400';
const panel = 'vm-panel p-4 sm:p-5';
const vmPath = (id: number) => '/dashboard/services/compute/vps/' + id + '#networking';

function useInventory<T>(url: string | null, revision: number) {
  const key = url + ':' + revision;
  const [read, setRead] = useState<{ key: string; data?: T; error?: string }>();
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    fetch(url, { cache: 'no-store', signal: controller.signal }).then(received<T>).then(
      data => { if (!controller.signal.aborted) setRead({ key, data }); },
      error => {
        if (!controller.signal.aborted) setRead({ key, error: error instanceof Error && !(error instanceof TypeError)
          ? error.message : 'Network data unavailable. Refresh to retry.' });
      },
    );
    return () => controller.abort();
  }, [url, key]);
  return read?.key === key ? read : null;
}

function Counts({ data }: { data: PrivateInventory }) {
  const totals = [
    ['Regional VPCs', data.networks.length],
    ['Subnets', data.networks.reduce((sum, vpc) => sum + vpc.subnets.length, 0)],
    ['VLAN groups', new Set(data.servers.flatMap(vm => vm.vlan?.group ? [vm.vlan.group] : [])).size],
    ['Attached servers', data.servers.filter(vm => vm.vpc?.state === 'active' || vm.vlan?.state === 'active').length],
  ] as const;
  return <dl className="vm-metrics">
    {totals.map(([label, count]) => <div key={label}><dt>{label}</dt><dd className="vm-figure">{count}</dd></div>)}
  </dl>;
}

function Issue({ message }: { message: string }) {
  return <p className="rounded-sm border border-amber-400/25 bg-amber-400/5 px-4 py-3 text-[13px] leading-5 text-amber-200">
    {message}
  </p>;
}

function Vpcs({ all, vm, detail, disabled, pick }: {
  all: Host[]; vm: Host; detail: PrivateDetail; disabled: boolean; pick: Pick;
}) {
  const vpc = detail.network;
  const owner = vpc?.serverId === vm.id;
  const responsible = all.find(host => host.id === vpc?.serverId);
  const managed = !disabled && owner && !detail.vpcIssue;
  const members = all.filter(host => host.vpc && host.vpc.key === vpc?.key);
  const mayAttach = !!vpc && !disabled && !detail.vpcIssue && !detail.link && !detail.routeIssue && !detail.attachmentIssue && detail.allowVpc;
  return <div className="space-y-4">
    {detail.vpcIssue && <Issue message={detail.vpcIssue} />}
    {detail.attachmentIssue && <Issue message={detail.attachmentIssue} />}
    {!vpc ? <div className={panel}>
      <h3 className="text-base font-semibold">No active VPC in {vm.regionName}</h3>
      <p className={muted + ' mt-1'}>Create a private address pool for machines in this region. The selected VM will manage its subnets.</p>
      <button type="button" className="vm-command vm-command-primary mt-4"
        disabled={disabled || !detail.allowVpc || !!detail.vpcIssue} onClick={() => pick({ action: 'create_vpc' })}>Create VPC</button>
    </div> : <>
      <section className={panel}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="break-all text-lg font-semibold">{vpc.label}</h3>
            <p className="mt-1 font-mono text-xs text-zinc-400">{vpc.pool} · {vpc.subnets.length} subnets · {members.length} attached</p>
          </div>
          <div className="flex flex-wrap gap-2">
            {owner && <button type="button" className={action} disabled={!managed || !detail.allowVpc}
              onClick={() => pick({ action: 'rename_vpc' })}>Rename VPC</button>}
            {detail.link ? <button type="button" className={action}
              disabled={disabled || !!detail.vpcIssue} onClick={() => pick({ action: 'detach_vpc' })}>Detach VPC</button>
              : <button type="button" className="vm-command vm-command-primary" disabled={!mayAttach}
                onClick={() => pick({ action: 'attach_vpc' })}>Attach VPC</button>}
          </div>
        </div>
        <p className={muted + ' mt-4 break-words'}>{owner ? 'This server manages the regional VPC. ' :
          'Use ' + (responsible?.name || 'the managing server') + ' to change the VPC and subnets. '}
          Only one VPC is available per account and region.</p>
        {detail.link && <p className="mt-3 text-sm text-white/80">Attached subnet · {vm.vpc?.cidr ?? 'Refresh to verify'}</p>}
      </section>
      <section>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="vm-section-title">Subnets</h3>
          {owner && (vpc.pool === vpc.cidr ?
            <button className={action} disabled={!managed || !!members.length || !detail.allowVpc}
              onClick={() => pick({ action: 'expand_vpc' })}>Expand pool</button> :
            <button className={action} disabled={!managed || !detail.allowVpc || vpc.subnets.length >= 256}
              onClick={() => pick({ action: 'add_subnet' })}>Add subnet</button>)}
        </div>
        <ul className="vm-panel divide-y divide-white/[.07]">
          {vpc.subnets.map(segment => {
            const assigned = members.filter(host => host.vpc?.subnet === segment.key);
            return <li className="flex flex-wrap items-center justify-between gap-3 p-4" key={segment.key}>
              <div className="min-w-0">
                <p className="break-all text-sm font-semibold">{segment.label}</p>
                <p className="mt-1 font-mono text-xs text-zinc-400">{segment.cidr}</p>
                <p className={muted + ' mt-2 break-words'}>{assigned.map(host => host.name).join(', ') || 'No members'}</p>
              </div>
              {owner && <div className="flex flex-wrap gap-2">
                <button className={action} aria-label={'Rename ' + segment.label} disabled={!managed || !detail.allowVpc}
                  onClick={() => pick({ action: 'rename_subnet', segment })}>Rename</button>
                {!segment.primary && <button className={action} aria-label={'Delete ' + segment.label} disabled={!managed || !!assigned.length}
                  onClick={() => pick({ action: 'remove_subnet', segment })}>Delete</button>}
              </div>}
            </li>;
          })}
        </ul>
      </section>
      {owner && <>
        {vpc.pool === vpc.cidr && <p className={muted}>To add subnets, detach all VPC links and expand the address pool.</p>}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/10 pt-4">
          <p className={muted}>Detach every VM and delete additional subnets before removing the VPC.</p>
          <button type="button" className={action + ' text-rose-300'} disabled={!managed || !!members.length || vpc.subnets.length !== 1}
            onClick={() => pick({ action: 'delete_vpc' })}>Delete VPC</button>
        </div>
      </>}
    </>}
    {!detail.allowVpc && <p className={muted}>This server has no included VPC allowance. Contact support to enable it.</p>}
  </div>;
}

function Vlans({ all, vm, detail, disabled, pick }: {
  all: Host[]; vm: Host; detail: PrivateDetail; disabled: boolean; pick: Pick;
}) {
  const group = vm.vlan?.group || detail.vlanGroup;
  const members = group ? all.filter(host => host.vlan?.group === group && host.region === vm.region) : [];
  const joined = !!detail.vlan;
  return <section className={panel}>
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h3 className="text-base font-semibold">{group ? 'VLAN · ' + group : 'No assigned VLAN group'}</h3>
        <p className={muted + ' mt-1'}>{group ? `${vm.regionName} · 172.27.0.0/24` : 'Contact support to enable a regional VLAN group for this server.'}</p>
      </div>
      <button type="button" className={joined ? action : 'vm-command vm-command-primary'}
        disabled={disabled || !!detail.vlanIssue || (!joined && (!detail.vlanGroup || !!detail.routeIssue))}
        onClick={() => pick({ action: joined ? 'detach_vlan' : 'attach_vlan' })}>{joined ? 'Leave VLAN' : 'Join VLAN'}</button>
    </div>
    <p className={muted + ' mb-4 mt-3'}>VLANs connect machines on a private layer 2 network. Use a guest firewall. Leave and rejoin to change an address.</p>
    {detail.vlanIssue && <Issue message={detail.vlanIssue} />}
    {members.length ? <ul className="mt-4 divide-y divide-white/10 border-t border-white/10">
      {members.map(member => <li key={member.id} className="flex flex-wrap justify-between gap-2 py-3">
        <Link className={accent + ' break-all'} href={vmPath(member.id)}>{member.name}</Link>
        <span className="font-mono text-[13px] text-white/75">{member.vlan?.address ?? 'Unverified'}</span>
      </li>)}
    </ul> : group && <p className={muted}>The first member creates the VLAN. An empty VLAN is retired automatically.</p>}
  </section>;
}

function Interfaces({ detail, disabled, pick }: { detail: PrivateDetail; disabled: boolean; pick: Pick }) {
  const edits = detail.edits;
  return <div className="space-y-4">
    <section className={panel}>
      <h3 className="text-base font-semibold">{detail.legacy ? 'Boot profile adapters' : 'Server adapters'}</h3>
      {!detail.adapters?.length && <p className={muted}>Interface details are unavailable.</p>}
      {detail.adapters?.map((group, i) => <div key={i} className="mt-3">
        {group.profile && <h4 className="mb-2 break-all text-sm text-zinc-400">{group.profile}</h4>}
        {!group.adapters.length && <p className={muted}>No explicit interfaces are configured.</p>}
        {group.adapters.map((nic, j) => <div className="flex flex-wrap items-baseline justify-between gap-3 border-t border-white/10 py-3" key={j}>
          <div>
            <span className="text-sm font-semibold">{nic.kind}</span>
            <p className="mt-1 break-all font-mono text-xs text-zinc-400">{nic.addresses.join(', ') || 'Address unavailable'}</p>
          </div>
          <span className={muted}>IPv4 {nic.ipv4} · IPv6 {nic.ipv6}{!nic.verified ? ' · Unverified' :
            nic.firewall != null ? nic.firewall ? ' · Firewall enabled' : ' · Firewall off' : ''}</span>
        </div>)}
      </div>)}
      {detail.legacy && detail.canUpgrade && <button className={action + ' mt-3'} disabled={disabled}
        onClick={() => pick({ action: 'upgrade' })}>Upgrade interfaces</button>}
    </section>
    {detail.link && edits && <section className={panel}>
      <h3 className="text-base font-semibold">Private routing</h3>
      <p className={muted + ' mt-2'}>{edits.reason || 'The primary public route stays in place.'}</p>
      {edits.address && <p className="mt-3 font-mono text-sm">{edits.address}</p>}
      <div className="mt-4 flex flex-wrap gap-2">
        <button className={action} disabled={disabled || !!detail.vpcIssue || !!edits.reason || !edits.address}
          onClick={() => pick({ action: 'set_vpc_address' })}>Change VPC address</button>
        <button className={action} disabled={disabled || !!detail.vpcIssue || !!edits.pinReason}
          onClick={() => pick({ action: 'prefer_public' })}>Prefer public route</button>
        <button className={action} disabled={disabled || !!detail.vpcIssue || !!edits.orderReason || !detail.vlan}
          onClick={() => pick({ action: 'order_private' })}>Reorder adapters</button>
      </div>
      {edits.pinReason && <p className={muted + ' mt-3'}>{edits.pinReason}</p>}
      {edits.orderReason && edits.orderReason !== edits.pinReason && <p className={muted}>{edits.orderReason}</p>}
    </section>}
  </div>;
}

function Region({ vm, inventory, revision, refresh }: {
  vm: Host; inventory: PrivateInventory; revision: number; refresh: (notice?: string) => void;
}) {
  const [mode, setMode] = useState<Mode>('VPCs');
  const [intent, setIntent] = useState<Intent | null>(null);
  const detail = useInventory<PrivateDetail>(endpoint + '/' + vm.id, revision);
  const data = detail?.data;
  if (!detail) return <p className={panel + ' text-sm'} role="status">Verifying network state…</p>;
  if (!data) return <p className={panel + ' text-sm text-amber-200'} role="alert">{detail.error}</p>;
  const saved = inventory.networks.find(n => n.region === vm.region);
  const stale = data.serverId !== vm.id || data.name !== vm.name || data.region !== vm.region ||
    data.network?.key !== saved?.key || data.network?.revision !== saved?.revision ||
    Boolean(vm.vpc) !== Boolean(data.link) || Boolean(vm.vlan) !== Boolean(data.vlan);
  const disabled = !data.access || data.blocked || vm.pending || stale || inventory.incomplete;
  const common = { all: inventory.servers, vm, detail: data, disabled, pick: setIntent };
  return <div className="min-w-0 space-y-4">
    <div role="group" aria-label="Network view" className="flex flex-wrap gap-1 border border-white/[.08] bg-[#111216] p-1.5">
      {(['VPCs', 'VLANs', 'Interfaces'] as Mode[]).map(view =>
        <button type="button" key={view} aria-pressed={mode === view} onClick={() => setMode(view)}
          className={`min-h-9 px-3 text-[13px] font-medium ${mode === view ? 'bg-[#ededee] text-[#08090b]' : 'text-white/70 hover:bg-white/5'}`}>
          {view}
        </button>)}
    </div>
    {stale ? <Issue message="The server or its networks changed. Refresh the inventory." /> :
      data.blocked || vm.pending ? <Issue message="An operation is awaiting confirmation or review. Changes are paused." /> :
      !data.access && <Issue message="Stop the selected server and wait for shutdown to finish before changing private networking." />}
    {data.routeIssue && mode !== 'Interfaces' && ((mode === 'VPCs' && !data.link) || (mode === 'VLANs' && !data.vlan)) &&
      <Issue message={data.routeIssue} />}
    {mode === 'VPCs' ? <Vpcs {...common} /> : mode === 'VLANs' ? <Vlans {...common} /> :
      <Interfaces detail={data} disabled={disabled} pick={setIntent} />}
    {intent && <Change intent={intent} data={data} vm={vm} machines={inventory.servers}
      close={() => { setIntent(null); refresh(); }} done={message => { setIntent(null); refresh(message); }} />}
  </div>;
}

export function NetworksWorkspace() {
  const [revision, setRevision] = useState(0);
  const [notice, setNotice] = useState('');
  const [selected, setSelected] = useState<number>();
  const [region, setRegion] = useState('');
  const read = useInventory<PrivateInventory>(endpoint, revision);
  const data = read?.data;
  const hosts = data?.servers ?? [];
  const regions = new Map(hosts.map(host => [host.region, host.regionName]));
  const visible = hosts.filter(host => !region || host.region === region);
  const vm = selected == null ? visible.find(host => host.vpc || host.vlan) ?? visible.find(host => host.eligible.length) ?? visible[0]
    : visible.find(host => host.id === selected);
  function refresh(message = '') {
    setNotice(message);
    setRevision(n => n + 1);
  }
  return <div className="vm-page">
    <div className="@container min-w-0 space-y-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-[30px] font-semibold leading-tight tracking-tight sm:text-[36px]">
          Private <span className="font-normal text-[#0095ff]">networks</span>
        </h1>
        <button className="vm-command" disabled={!read} onClick={() => refresh()}>Refresh</button>
      </header>
      {notice && <p className="text-sm text-emerald-300" role="status">{notice}</p>}
      {!read ? <p className={muted} role="status">Loading private networks…</p> :
        !data ? <p className={panel + ' text-amber-200'} role="alert">{read.error}</p> : <>
          <Counts data={data} />
          {data.incomplete && <Issue message="Some resources no longer match their registered server. Contact support before making changes." />}
          {!hosts.length ? <section className={panel}>
            <h2 className="vm-section-title">No eligible servers</h2>
            <p className={muted + ' my-3'}>Use a compatible VM in a region with private networking to get started.</p>
            <Link className="vm-command vm-command-primary" href="/dashboard/services/compute/vps/new">Create VM</Link>
          </section> : <>
            <div className="grid min-w-0 items-end gap-3 @[640px]:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)_auto]">
              <label className="min-w-0">
                <span className="vm-caption">Region</span>
                <select className={field + ' mt-2 block w-full'} value={region}
                  onChange={e => { setRegion(e.target.value); setSelected(undefined); setNotice(''); }}>
                  <option value="">All regions</option>
                  {Array.from(regions).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
                </select>
              </label>
              <label className="min-w-0">
                <span className="vm-caption">Server</span>
                <select className={field + ' mt-2 block w-full'} value={vm?.id ?? ''}
                  onChange={e => { setSelected(Number(e.target.value)); setNotice(''); }}>
                  {!vm && <option value="">Select a server</option>}
                  {visible.map(host => <option value={host.id} key={host.id}>{host.name} · {host.regionName} · {host.status}</option>)}
                </select>
              </label>
              {vm && <Link href={vmPath(vm.id)} className="vm-command">Manage server</Link>}
            </div>
            <div className="grid min-w-0 items-start gap-5 @[970px]:grid-cols-[minmax(0,1fr)_310px]">
              {vm ? <Region key={vm.id} vm={vm} inventory={data} revision={revision} refresh={refresh} /> :
                <p className={muted}>Choose a server to inspect its network.</p>}
              <aside className={panel}>
                <h2 className="text-base font-semibold">Regional inventory</h2>
                <p className={muted + ' mt-1'}>Select a server to verify its attachments.</p>
                <ul className="mt-4 divide-y divide-white/[.07] border-t border-white/10">
                  {visible.map(host => {
                    const vpc = data.networks.find(n => n.serverId === host.id);
                    const items = [vpc ? 'Manages ' + vpc.label : '', host.vpc?.cidr, host.vlan?.address].filter(Boolean);
                    return <li key={host.id}>
                      <button type="button" aria-pressed={vm?.id === host.id} onClick={() => { setSelected(host.id); setNotice(''); }}
                        className={`block w-full break-words py-3 text-left hover:text-sky-300 ${vm?.id === host.id ? 'text-sky-300' : 'text-white/90'}`}>
                        <span className="block break-all text-[13px] font-semibold">{host.name}</span>
                        <span className="mt-1 block text-xs text-zinc-400">{host.regionName} · {host.status}</span>
                        <span className="mt-1 block break-all font-mono text-[11px] text-white/65">
                          {host.pending ? 'Review pending' : items.join(' · ') || 'No attachments'}
                        </span>
                      </button>
                    </li>;
                  })}
                </ul>
                <Link className={accent + ' block border-t border-white/10 pt-3'} href="/dashboard/services/networking/addresses">IP addresses →</Link>
              </aside>
            </div>
          </>}
        </>}
    </div>
  </div>;
}
