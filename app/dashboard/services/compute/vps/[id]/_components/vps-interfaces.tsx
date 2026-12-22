'use client';

import { useEffect, useId, useState } from 'react';
import { ChevronDown, Network, RefreshCw } from 'lucide-react';
import type { InterfaceInventory } from '@/lib/services/compute/providers/linode/interfaces';
import type { ServerData } from './types';
import { VpsNetworkManager } from './vps-network-manager';

const role = { default: 'Default', eligible: 'Eligible', ineligible: 'Ineligible', unknown: 'Unreported' };
const time = (value: string) => new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const control = 'rounded-md text-xs text-sky-300 hover:text-sky-200 focus-visible:outline-2 focus-visible:outline-sky-400';

function Inventory({ data }: { data: InterfaceInventory }) {
  if (data.mode === 'unsupported') return <p>This server does not report its interface type.</p>;
  const legacy = data.mode === 'profiles';
  return (
    <div className="space-y-4">
      {legacy && <p>These settings belong to boot profiles. The active profile and live routes are not reported.</p>}
      {!data.groups.length && <p>No boot profiles were returned.</p>}
      {data.groups.map(({ profile, helper, adapters }, groupIndex) => (
        <div key={groupIndex} className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-zinc-100">{profile ?? 'Instance interfaces'}</span>
            <span>Network helper · {helper === null ? 'Unreported' : helper ? 'On' : 'Off'}</span>
          </div>
          {!adapters.length && <p className="text-sm">{legacy ? 'No explicit interfaces in this profile.' : 'No interfaces assigned.'}</p>}
          {adapters.map((item, i) => (
            <article key={i} className="rounded-lg border border-white/10 bg-[#101115] p-4">
              <header className="flex flex-wrap items-center gap-2">
                <h4 className="text-sm font-semibold text-zinc-100">{item.kind}</h4>
                {!item.verified && <span className="text-xs text-amber-200">Inventory only · details unavailable</span>}
                {legacy && <span className="text-xs">Slot {i + 1}{item.primary && ' · Preferred route'}</span>}
                {item.active !== null && <span className="text-xs">{item.active ? 'Active' : 'Inactive'}</span>}
                {item.version && <span className="text-xs">Version {item.version}</span>}
                {item.updated && <time className="ml-auto text-xs" dateTime={item.updated}>{time(item.updated)}</time>}
              </header>
              <dl className="mt-3 grid grid-cols-2 gap-3 text-xs md:grid-cols-4">
                {(!legacy || item.mac) && <div className="col-span-2 md:col-span-1">
                  <dt>MAC address</dt><dd className="mt-1 break-all font-mono text-zinc-200">{item.mac ?? 'Unreported'}</dd>
                </div>}
                {!legacy && <div><dt>IPv4 route</dt><dd className="mt-1 text-zinc-200">{role[item.ipv4]}</dd></div>}
                {!legacy && <div><dt>IPv6 route</dt><dd className="mt-1 text-zinc-200">{role[item.ipv6]}</dd></div>}
                {!legacy && <div><dt>Firewall</dt><dd className="mt-1 text-zinc-200">
                  {item.kind === 'VLAN' || item.kind === 'RDMA VPC' ? 'Not supported' :
                    item.firewall === null ? 'Unreported' : item.firewall ? 'Active' : 'None active'}
                  {item.firewallCount !== null && <span> · {item.firewallCount} assigned</span>}
                </dd></div>}
                {item.addresses.length > 0 && <div className="col-span-full">
                  <dt>Assigned addresses</dt>
                  <dd className="mt-1 break-all font-mono text-zinc-200">{item.addresses.join(' · ')}</dd>
                </div>}
              </dl>
            </article>
          ))}
        </div>
      ))}
      {data.historySupported && (
        <div className="border-t border-white/10 pt-4">
          <h4 className="mb-2 font-medium text-zinc-100">Recent interface versions</h4>
          {data.history === null ? <p>Version history is unavailable.</p> : data.history.length === 0 ? (
            <p>No changes reported for this server.</p>
          ) : (
            <ul className="divide-y divide-white/10">
              {data.history.map((revision, index) => (
                <li key={index} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-xs">
                  <time dateTime={revision.created}>{time(revision.created)}</time>
                  <span className="text-zinc-200">{revision.kind} · v{revision.version}</span>
                  {revision.mac && <span className="font-mono">{revision.mac}</span>}
                  {revision.ipv4 && <span>IPv4 default</span>}
                  {revision.ipv6 && <span>IPv6 default</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function InterfacePanel({ id }: { id: number }) {
  const [revision, setRevision] = useState(0);
  const [data, setData] = useState<InterfaceInventory | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    fetch(`/api/services/compute/vms/${id}/interfaces`, { signal: controller.signal, cache: 'no-store' })
      .then(async response => {
        if (!response.ok) throw new Error();
        const result = await response.json();
        if (!result?.ok || !result.data) throw new Error();
        if (!controller.signal.aborted) setData(result.data);
      })
      .catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  }, [id, revision]);
  return (
    <div className="space-y-3 border-t border-white/10 px-4 py-4 text-[13px] text-zinc-400">
      {!data && !error ? <p role="status">Loading network interfaces…</p> : (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {error ? <p role="alert">Couldn’t load network interfaces.</p> :
            data && <span className="text-xs">Last checked {time(data.observedAt)}</span>}
          <button type="button" className={`${control} inline-flex items-center gap-1.5 px-1 py-1`}
            onClick={() => { setError(false); setData(null); setRevision(n => n + 1); }}>
            <RefreshCw className="size-3" />{error ? 'Retry' : 'Refresh interfaces'}
          </button>
        </div>
      )}
      {data && <Inventory data={data} />}
    </div>
  );
}

// Keep this secondary read on demand, including version lookup on supported VMs.
export function VpsInterfaces({ server }: { server: ServerData }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  if (server.provider !== 'linode') return null;
  return (
    <>
    <VpsNetworkManager server={server} />
    <section className="rounded-lg border border-white/10 bg-[#111216]">
      <button type="button" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(v => !v)}
        className={`${control} flex w-full items-center gap-3 p-4 text-left`}>
        <Network className="size-4" />
        <span className="flex-1 text-sm font-semibold text-zinc-100">Interfaces and routing</span>
        <ChevronDown className={`size-4 text-zinc-400 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      <div id={panelId} hidden={!open}>{open && <InterfacePanel key={server.id} id={server.id} />}</div>
    </section>
    </>
  );
}
