'use client';

import { useCallback, useEffect, useState } from 'react';
import { Bell, Check, Copy, Loader2, Users } from 'lucide-react';
import { toast } from 'sonner';
import { copyToClipboard } from '@/lib/utils/safe-clipboard';
import type { AlertRule, FleetGrant, FleetRequest } from '@/lib/services/compute/fleet-management';

const field = 'min-w-0 h-10 rounded-lg border border-white/15 bg-[#0a0b0f] px-3 text-sm text-zinc-100 focus:border-sky-400 focus:outline-none';
const button = 'inline-flex items-center justify-center gap-2 h-10 rounded-lg border border-sky-400/25 bg-sky-400/10 px-4 text-sm font-medium text-sky-300 hover:bg-sky-400/20 disabled:opacity-50';
const label = 'text-sm text-zinc-300';
type AccessView = { members: FleetGrant[]; rule: AlertRule | null };

export function AccessPanel({ id, alerts = false }: { id: number; alerts?: boolean }) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<AccessView>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision,setRevision] = useState(0);
  const request = useCallback(async (body?: FleetRequest, signal?: AbortSignal) => {
    setBusy(true); setError('');
    try {
      const res = await fetch('/api/services/compute/fleet?server_id=' + id, {
        cache:'no-store', signal,
        ...(body && { method:'POST', body:JSON.stringify(body), headers:{'Content-Type':'application/json'} }),
      });
      const json = await res.json();
      if (signal?.aborted) return;
      if (!res.ok || !json.data) throw new Error(json.message || 'Unable to verify the settings.');
      if (body) {
        toast.success(alerts ? 'Alert settings updated' : 'Server access updated');
        setView(undefined); setRevision(value => value+1);
      } else setView(json.data);
    } catch (e) {
      if (!signal?.aborted) setError(e instanceof Error ? e.message : 'Unable to load the server settings.');
    } finally { if (!signal?.aborted) setBusy(false); }
  }, [id, alerts]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void request(undefined, controller.signal);
    return () => controller.abort();
  }, [open, request, revision]);

  const rule = view?.rule;
  const Icon = alerts ? Bell : Users;
  return <section className="rounded-xl border border-white/10 bg-[#101216] p-5">
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex w-full text-left items-center gap-3">
      <Icon size={18} className="text-sky-300 shrink-0"/>
      <span className="flex-1 font-semibold">{alerts ? 'Alerts & maintenance' : 'Team access'}</span>
      <span className="text-sky-300 text-sm">{open ? 'Close' : 'Manage'}</span>
    </button>
    {open && <div className="mt-4 space-y-4 border-t border-white/10 pt-4">
      {error && <div role="alert" className="text-sm text-amber-200">{error} <button type="button" className="underline" onClick={() => setRevision(n=>n+1)}>Retry</button></div>}
      {busy && <Loader2 className="animate-spin text-zinc-400" size={17} aria-label="Loading settings"/>}
      {view && alerts && <form className="space-y-4" onSubmit={event => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        void request({operation:'alerts',server_id:id,cpu_percent:Number(form.get('cpu')) || null,
          transfer_gb:Number(form.get('transfer')) || null,maintenance:form.has('maintenance')});
      }}>
        <p className="text-sm text-zinc-400">Receive in-app notifications. Leave a threshold blank to switch it off. Clear every option to stop notifications.</p>
        <div className="flex gap-4 flex-wrap">
          <label className={label}>Average CPU over 15 minutes (%)
            <input type="number" min="1" max="100" name="cpu" className={field+' mt-2 block w-full'} defaultValue={rule?.cpu_percent ?? ''} placeholder="Off" />
          </label>
          <label className={label}>Monthly transfer (GB)
            <input type="number" min="1" max="10000000" name="transfer" className={field+' mt-2 block w-full'} defaultValue={rule?.transfer_gb ?? ''} placeholder="Off"/>
          </label>
        </div>
        <label className={label+' flex items-center gap-2'}><input name="maintenance" type="checkbox" defaultChecked={rule?.maintenance ?? false}/> Notify me of scheduled host maintenance</label>
        {rule && <p className="text-xs text-zinc-400">{rule.last_checked_at ? 'Last check · ' + new Date(rule.last_checked_at).toLocaleString() : 'Waiting for the first check.'}
          {rule.last_error && <span className="text-amber-300"> · {rule.last_error}</span>}</p>}
        <button type="submit" className={button} disabled={busy}>Save alerts</button>
      </form>}
      {view && !alerts && <>
        <p className="text-sm text-zinc-400">Viewers can see this machine’s name, location and power state. Operators can also start, stop and restart it. Billing, console, storage and deletion stay with the owner.</p>
        <p className="text-sm text-zinc-400">Ask your teammate for their account ID under Virtual machines → Fleet tools. Enter the same ID again to change a role.</p>
        <form className="flex flex-wrap items-end gap-3" onSubmit={event => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          void request({operation:'member',server_id:id,member_id:String(form.get('member')).trim(),
            role:form.get('role')==='operator'?'operator':'viewer',confirm:true});
        }}>
          <label className={label+' flex-1 min-w-44'}>Verified account ID
            <input name="member" type="text" autoComplete="off" pattern="[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}" className={field+' mt-2 block w-full font-mono'} required />
          </label>
          <label className={label}>Role
            <select name="role" className={field+' mt-2 block'}><option value="viewer">Viewer</option><option value="operator">Operator</option></select>
          </label>
          <button type="submit" disabled={busy} className={button}><Check size={15}/>Grant access</button>
        </form>
        {view.members.length === 0 ? <p className="text-sm text-zinc-400">Only you have customer access.</p> :
          view.members.map(member => <div key={member.member_id} className="flex gap-3 flex-wrap items-center text-sm border-t border-white/10 pt-3">
            <button className="font-mono break-all text-left hover:text-sky-300" title="Copy account ID" onClick={() => void copyToClipboard(member.member_id)}>
              {member.member_id} <Copy size={12} className="inline"/>
            </button>
            <span className="text-zinc-400 capitalize">{member.role}</span>
            <button type="button" className="ml-auto text-rose-300" disabled={busy}
              onClick={() => void request({operation:'member',server_id:id,member_id:member.member_id,role:'remove',confirm:true})}>Revoke</button>
          </div>)}
      </>}
    </div>}
  </section>;
}
