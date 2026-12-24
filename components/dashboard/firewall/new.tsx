'use client';

import Link from 'next/link';
import { useState } from 'react';
import type { Inventory, MachineSummary } from '@/lib/services/networking/firewalls/policy';

import { api, root, Pending, useInventory } from './client';

function state(row: MachineSummary) {
  if (!row.policy) return row.included ? 'Eligible' : 'Setup required';
  return row.policy.state !== 'active' ? 'Review' : row.policy.enabled ? 'Enabled' : 'Disabled';
}

function Destination({ row }: { row: MachineSummary }) {
  return <li className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 px-4 py-4 hover:bg-white/[.02] @[820px]:grid-cols-[minmax(170px,1.5fr)_1.3fr_1fr_1fr_1fr_auto]">
    <div className="min-w-0">
      <Link href={root + '/' + row.id} className="block truncate text-sm font-semibold hover:text-[#58b8ff]">{row.policy?.name || row.name}</Link>
      <p className="mt-1 text-xs text-zinc-400">{row.policy?.target ?? 'No registered policy'}</p>
    </div>
    <div className="min-w-0 text-right @[820px]:text-left">
      <Link href={'/dashboard/services/compute/vps/' + row.id + '#networking'} className="block truncate text-[13px] text-[#58b8ff] hover:underline">{row.name}</Link>
      <p className="mt-1 text-xs capitalize text-zinc-400">{row.status}</p>
    </div>
    <span className="font-mono text-xs text-zinc-300">{row.region}</span>
    <span className="text-right text-xs text-zinc-300 @[820px]:text-left">{row.policy ? row.policy.inbound + ' in · ' + row.policy.outbound + ' out' : '—'}</span>
    <span className={`text-[13px] ${state(row) === 'Enabled' ? 'text-emerald-300' : state(row) === 'Review' || state(row) === 'Disabled' ? 'text-amber-300' : 'text-zinc-400'}`}>{state(row)}</span>
    <Link href={root + '/' + row.id} className="vm-command justify-self-end min-w-24">
      {row.policy ? 'Manage' : row.included ? 'Configure' : 'Inspect'}
    </Link>
  </li>;
}

export default function Firewalls({ create = false }: { create?: boolean }) {
  const [refresh, setRefresh] = useState(0);
  const response = useInventory<Inventory>(api, refresh);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('All');
  const machines = response?.data?.machines ?? [];
  const policies = machines.filter(machine => machine.policy);
  const available = machines.filter(machine => !machine.policy);
  const rows = create ? available : machines;
  const match = rows.filter(row => (filter === 'All' || state(row) === filter) &&
    [row.name, row.region, row.policy?.name].some(value => value?.toLowerCase().includes(query.trim().toLowerCase())));
  const retry = () => setRefresh(n => n + 1);

  return <div className="vm-page"><div className="@container min-w-0 space-y-7">
    <header className="flex flex-wrap items-center justify-between gap-4">
      <div>
        {create && <Link href={root} className="vm-caption mb-3 inline-block hover:text-sky-300">← All firewalls</Link>}
        <h1 className="text-[30px] font-semibold leading-tight tracking-tight sm:text-[34px]">
          {create ? 'Create ' : 'Cloud '}<span className="font-normal text-[#0095ff]">{create ? 'firewall' : 'firewalls'}</span>
        </h1>
        <p className="mt-2 max-w-2xl text-[13px] text-zinc-400">
          {create ? 'Choose one VM. The policy applies to its verified public interface or boot profile.' :
            'Manage dedicated VM policies. Open a machine to verify its current assignment.'}
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="vm-command" onClick={retry} disabled={!response}>Refresh</button>
        {!create && <Link className="vm-command vm-command-primary" href={root + '/new'}>Create firewall</Link>}
      </div>
    </header>
    {!response?.data ? <Pending message={response?.error} retry={retry} /> : <>
      {!create && <dl className="vm-metrics">
        {[
          ['Registered policies', policies.length],
          ['Enabled', policies.filter(row => state(row) === 'Enabled').length],
          ['Disabled', policies.filter(row => state(row) === 'Disabled').length],
          ['Pending or in review', policies.filter(row => state(row) === 'Review').length],
        ].map(([title, count]) => <div key={title}><dt>{title}</dt><dd className="vm-figure">{count}</dd></div>)}
      </dl>}
      <section>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <h2 className="vm-section-title">{create ? 'Select a machine' : 'Policy assignments'}</h2>
          <span className="vm-caption">{match.length} of {rows.length} machines</span>
        </div>
        {!!rows.length && <div className="mb-3 flex flex-wrap items-center gap-2 border border-white/[.08] bg-[#111216] p-1.5">
          <div className="flex flex-wrap gap-1" role="group" aria-label="Filter assignments">
            {(create ? ['All','Eligible','Setup required'] : ['All','Enabled','Disabled','Eligible','Review','Setup required']).map(key =>
              <button type="button" key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}
                className={`h-9 px-3 text-xs ${filter === key ? 'bg-zinc-100 text-black' : 'text-zinc-300 hover:bg-white/5'}`}>{key}</button>)}
          </div>
          <input type="search" value={query} onChange={event => setQuery(event.target.value)}
            placeholder="Filter by policy, machine or region" aria-label="Search firewalls"
            className="h-9 min-w-[180px] flex-1 bg-transparent px-2 text-[13px] text-white" />
        </div>}
        {!match.length ? <div className="vm-panel space-y-3 p-7 text-sm text-zinc-300">
          {rows.length ? <><p>No matches for this filter.</p><button className="vm-command" onClick={() => { setQuery(''); setFilter('All'); }}>Clear filters</button></>
            : machines.length ? <p>All eligible machines already have a registered policy. <Link className="text-sky-300" href={root}>Manage firewalls</Link></p>
            : <><p>No compatible virtual machines found.</p><Link className="vm-command" href="/dashboard/services/compute/vps/new">Create a VM</Link></>}
        </div> : <>
          <div className="vm-caption hidden gap-3 px-4 py-2 @[820px]:grid @[820px]:grid-cols-[minmax(170px,1.5fr)_1.3fr_1fr_1fr_1fr_96px]">
            <span>Policy</span><span>Machine</span><span>Region</span><span>User rules</span><span>Registry</span>
          </div>
          <ul className="divide-y divide-white/[.065] border border-white/[.08] bg-[#0f1115]">
            {match.map(row => <Destination key={row.id} row={row}/>)}
          </ul>
        </>}
        <p className="mt-4 max-w-3xl text-xs leading-5 text-zinc-400">
          This inventory tracks dedicated policies. Existing account-wide or shared assignments stay under operator control.
          Setup requires an approved management address and verified recovery access.
        </p>
      </section>
    </>}
  </div></div>;
}
