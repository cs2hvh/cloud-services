'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRight, Copy, Cpu, Globe2, Loader2, RefreshCw } from 'lucide-react';
import type { Action } from '@/lib/services/compute/providers/linode/mobility-eligibility';
import type { MobilityOverview, MobilityStatus } from '@/lib/services/compute/providers/linode/mobility';
import type { ServerData } from './types';

const actions = [
  { id: 'clone', label: 'Clone server', icon: Copy, hint: 'Copy local disks and the boot profile to a new stopped VM.' },
  { id: 'migrate', label: 'Move region', icon: Globe2, hint: 'Move this machine to another region. Its public addresses will change.' },
  { id: 'upgrade', label: 'Upgrade generation', icon: Cpu, hint: 'Move to the eligible successor plan at your current rate.' },
] as const;
const input = 'mt-2 block w-full rounded-lg border border-white/15 bg-[#0e0f11] px-3 py-2.5 text-sm text-white focus-visible:outline-sky-400';
const secondary = 'inline-flex items-center justify-center gap-2 rounded-lg border border-white/15 px-3 py-2 text-[13px] hover:bg-white/5 disabled:opacity-50';
const primary = 'inline-flex items-center justify-center gap-2 rounded-lg bg-sky-400 px-4 py-2.5 text-sm font-semibold text-zinc-950 hover:bg-sky-300 disabled:opacity-40';
const money = (amount: number) => `$${Number(amount).toFixed(5)}/hr`;
const active = (item: MobilityStatus) => ['submitting', 'observing', 'review'].includes(item.state);
const actionName = (id: Action) => actions.find(a => a.id === id)?.label;
interface Props { server: ServerData; onRefresh: () => void }

export function VpsMobility({ server, onRefresh }: Props) {
  if (server.provider !== 'linode') return null;
  return <Panel key={server.id} server={server} onRefresh={onRefresh} />;
}

function Panel({ server, onRefresh }: Props) {
  const endpoint = `/api/services/compute/vms/${server.id}/mobility`;
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<MobilityOverview>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [action, setAction] = useState<Action>();
  const [region, setRegion] = useState('');
  const [label, setLabel] = useState('');
  const [name, setName] = useState('');
  const [ack, setAck] = useState(false);
  const [saving, setSaving] = useState(false);
  const request = useRef<{ key: string; body: string } | null>(null);
  const previous = useRef<MobilityStatus | undefined>(undefined);
  const submitting = useRef(false);
  const refresh = useRef(onRefresh);
  refresh.current = onRefresh;

  const read = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      const response = await fetch(endpoint, { cache: 'no-store' });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result?.data) {
        setError(result?.message || 'Unable to load mobility options.');
        return;
      }
      const overview = result.data as MobilityOverview;
      const last = previous.current;
      if (last && active(last) && overview.operations.some(item => item.id === last.id && !active(item))) {
        refresh.current();
        setNotice('');
      }
      previous.current = overview.operations[0];
      setData(overview);
    } catch {
      setError('Unable to load mobility options. Check your connection and retry.');
    } finally {
      setBusy(false);
    }
  }, [endpoint]);

  useEffect(() => {
    if (open) {
      setAction(undefined);
      void read();
    }
  }, [open, read, server.status]);
  const operation = data?.operations.find(active);
  useEffect(() => {
    if (!open || !operation || busy || saving || error) return;
    const timer = setTimeout(() => void read(), operation.state === 'review' ? 60_000 : 15_000);
    return () => clearTimeout(timer);
  }, [open, operation, busy, saving, error, read]);

  const target = action === 'migrate' ? data?.migrations.find(item => item.region === region)
    : action === 'clone' ? data?.clone : action === 'upgrade' ? data?.upgrade : null;
  const validLabel = action !== 'clone' || /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,62}[a-zA-Z0-9]$/.test(label.trim());
  const ready = server.status === 'stopped' && target && validLabel && ack && !!server.name &&
    name === server.name && !busy && !saving && !error && !operation;

  const submit = async () => {
    if (!ready || !target || submitting.current) return;
    submitting.current = true;
    setSaving(true);
    setNotice('');
    try {
      const intent = {
        action, confirm_name: name, expected_hourly_usd: target.hourlyUSD, acknowledge: true,
        ...(action === 'clone' ? { label: label.trim() } : action === 'migrate' ? { region } : {}),
      };
      const body = JSON.stringify(intent);
      if (request.current?.body !== body) request.current = { key: crypto.randomUUID(), body };
      const response = await fetch(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...intent, request_id: request.current.key }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result?.data) {
        setNotice(result?.message || 'Submission unconfirmed. Check activity before retrying.');
      } else {
        previous.current = result.data;
        setNotice(result.data.message);
        request.current = null;
      }
    } catch {
      setNotice('Submission unconfirmed. Check activity before retrying.');
    } finally {
      setAction(undefined);
      await read();
      submitting.current = false;
      setSaving(false);
    }
  };

  return (
    <section className="rounded-xl border border-white/10 bg-[#111214] p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold">Clone, migrate and upgrade</h3>
          <p className="mt-1 text-[13px] text-zinc-400">Check server compatibility, available regions and pricing.</p>
        </div>
        <button type="button" className={secondary} disabled={busy || saving} aria-expanded={open}
          onClick={() => setOpen(value => !value)}>{open ? 'Close options' : 'Check options'}</button>
      </div>
      {open && <>
        <div className="flex justify-between gap-3 items-center flex-wrap">
          <span className="text-[13px] text-zinc-300 tabular-nums">Current rate · {money(server.hourly_cost)}</span>
          <button type="button" className={secondary} onClick={() => { setAction(undefined); void read(); }} disabled={busy || saving}>
            {busy ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}{error ? 'Retry' : 'Refresh'}
          </button>
        </div>
        {error && <p role="alert" className="text-sm text-rose-300">{error}</p>}
        {notice && !operation && <p role="status" className="text-sm text-sky-200">{notice}</p>}
        {!error && data?.reason && <p role="status" className="text-[13px] text-amber-200">{data.reason}</p>}
        {data?.eligible && !error && (
          <div className="grid gap-2 md:grid-cols-3">
            {actions.map(item => {
              const enabled = item.id === 'clone' ? data.clone : item.id === 'upgrade' ? data.upgrade : data.migrations.length;
              return <button key={item.id} type="button" disabled={!enabled || busy || saving}
                aria-pressed={action === item.id}
                className={`rounded-lg border p-4 text-left disabled:opacity-50 transition-colors ${action === item.id
                  ? 'border-sky-400/60 bg-sky-400/[0.06]' : 'border-white/10 enabled:hover:border-white/25'}`}
                onClick={() => { setAction(item.id); setName(''); setAck(false); setRegion(''); setNotice(''); }}>
                <item.icon size={18} className="mb-3 text-sky-300" />
                <span className="block font-medium text-sm">{item.label}</span>
                <span className="block mt-1 text-xs leading-5 text-zinc-400">{enabled ? item.hint :
                  item.id === 'upgrade' ? 'No eligible successor plan.' : 'Unavailable for this configuration.'}</span>
              </button>;
            })}
          </div>
        )}
        {action && !error && data?.eligible && <div className="rounded-lg border border-white/10 p-4 space-y-4">
          {action === 'clone' && <label className="block text-sm">New server name
            <input value={label} maxLength={64} className={input} autoComplete="off" onChange={e => setLabel(e.target.value)} />
            {!validLabel && <span className="block mt-2 text-xs text-zinc-400">Use 3–64 letters, digits, dots, dashes or underscores, with a letter or digit at both ends.</span>}
          </label>}
          {action === 'migrate' && <label className="block text-sm">Destination region
            <select className={input} value={region} onChange={e => { setRegion(e.target.value); setAck(false); setName(''); }}>
              <option value="">Select a region</option>
              {data.migrations.map(option => <option key={option.region} value={option.region}>
                {option.regionLabel} · {money(option.hourlyUSD)}
              </option>)}
            </select>
          </label>}
          {target && <>
            <div className="space-y-1 text-sm">
              <p className="font-medium">{target.regionLabel} · {target.vcpus} vCPU · {target.memoryMB / 1024} GB RAM · {target.diskGB} GB disk</p>
              <p className="text-sky-200 font-mono text-[13px]">
                {action === 'clone' ? 'Additional rate' : 'New rate'} · {money(target.hourlyUSD)}
              </p>
              {action === 'clone' && <p className="text-[13px] text-zinc-400">A temporary hold reserves one hour. The new VM starts billing when verified, even while stopped. Your original VM is billed separately.</p>}
            </div>
            <p className="text-[13px] leading-5 text-amber-200">
              {action === 'clone' ? 'The copy stays off and inherits local files, services and credentials. Review access and scheduled jobs before starting it. The new server has a different IP and does not inherit deletion protection.'
                : action === 'migrate' ? 'The server is unavailable during migration. Public IP addresses change and you must update DNS and any address-based rules. The server may restart.'
                : 'The server is unavailable during the hardware change. The existing hourly rate stays fixed. Disk partitions are not automatically enlarged.'}
            </p>
            <label className="block text-sm break-words">Type <strong>{server.name}</strong> to confirm
              <input className={input} value={name} autoComplete="off" onChange={e => setName(e.target.value)} disabled={saving} />
            </label>
            <label className="flex items-start gap-2 text-[13px] text-zinc-300">
              <input type="checkbox" className="mt-0.5 size-4 accent-sky-400" checked={ack} disabled={saving} onChange={e => setAck(e.target.checked)} />
              I understand the hourly cost, downtime and recovery implications.
            </label>
            <button type="button" className={primary} disabled={!ready} onClick={submit}>
              {saving && <Loader2 size={16} className="animate-spin" />}{actionName(action)}
              <ArrowRight size={15} />
            </button>
          </>}
        </div>}
        {!!data?.operations.length && <div className="space-y-3">
          <h4 className="text-sm font-semibold">Recent operations</h4>
          {data.operations.map(item => <div key={item.id} className="border-t border-white/10 pt-3 text-[13px]">
            <div className="flex justify-between flex-wrap gap-2">
              <span>{actionName(item.action)} · {item.state}</span>
              <time className="text-zinc-400">{new Date(item.created_at).toLocaleString()}</time>
            </div>
            <p className="mt-1 text-zinc-400">{item.message}</p>
            <code className="block mt-1 text-[11px] text-zinc-500 break-all">{item.id}</code>
            {item.state === 'completed' && item.action === 'clone' &&
              <Link className="inline-block mt-2 text-sky-300 hover:underline" href={`/dashboard/services/compute/vps/${item.server_id}`}>View cloned server</Link>}
          </div>)}
        </div>}
      </>}
    </section>
  );
}
