'use client';

import { useCallback, useEffect, useState } from 'react';
import { Copy, Loader2, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { copyToClipboard } from '@/lib/utils/safe-clipboard';
import type { ActionResult, SharedVM } from '@/lib/services/compute/fleet-management';
import type { FleetRow } from './fleet';
import { primary, secondary, StateBadge } from './fleet-summary';

type Target = Pick<SharedVM, 'id' | 'name' | 'status'>;
const names = { start: 'Start', stop: 'Stop', reboot: 'Restart' };
type Action = keyof typeof names;

export function FleetTools({ rows, owner, refresh, disabled }: {
  rows: FleetRow[]; owner: string; refresh: () => void; disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [shared, setShared] = useState<SharedVM[]>();
  const [loading,setLoading] = useState(false);
  const [error,setError] = useState('');
  const [action, setAction] = useState<Action>('start');
  const [selected,setSelected] = useState<Target[]>([]);
  const [review, setReview] = useState(false);
  const [busy,setBusy] = useState(false);
  const [filter,setFilter] = useState('');
  const [results,setResults] = useState<ActionResult[]>([]);
  const load = useCallback(async (signal?:AbortSignal) => {
    setLoading(true);
    setShared(undefined);
    setError('');
    try {
      const response = await fetch('/api/services/compute/fleet', {cache:'no-store',signal});
      const json = await response.json();
      if (!response.ok || !Array.isArray(json.data)) throw new Error();
      if (!signal?.aborted) setShared(json.data);
    } catch {
      if (!signal?.aborted) setError('The shared inventory could not be loaded. Only personal machines are shown.');
    } finally { if (!signal?.aborted) setLoading(false); }
  }, []);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [open,load]);
  function reset() { setReview(false); setSelected([]); setResults([]); setFilter(''); }
  const owned = rows.filter(r=>r.provider==='linode').map(r=>({id:r.id, name:r.name,status:r.status || 'unknown',role:'owner',location:r.region_label || r.location}));
  const machines = [...owned,...(shared ?? [])].filter(m=>m.name.toLowerCase().includes(filter.trim().toLowerCase()));
  const submit = async () => {
    if (!review || busy || !selected.length || disabled) return;
    setBusy(true);
    try {
      const response = await fetch('/api/services/compute/fleet', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({operation:'power',action,confirm:true,instances:selected.map(({id,name})=>({id,name}))}),
      });
      const json = await response.json();
      if (!response.ok || !Array.isArray(json.data)) throw new Error(json.message || 'Unable to confirm the operation.');
      setResults(json.data);
      refresh();
    } catch (err) {
      setReview(false);
      setSelected([]);
      setError(err instanceof Error ? err.message : 'Check server states before retrying.');
    } finally { setBusy(false); }
  };
  return (
    <Dialog open={open} onOpenChange={value=>{ if(!busy){setOpen(value);reset();} }}>
      <button type="button" className={secondary} onClick={()=>setOpen(true)}>Fleet tools</button>
      <DialogContent className="vm-workspace sm:max-w-2xl rounded-[5px] bg-[#111216] text-zinc-100 border-white/10 max-h-[90dvh] overflow-auto">
        <DialogHeader>
          <DialogTitle>{results.length ? 'Power request results' : review ? 'Confirm power changes' : 'Fleet tools'}</DialogTitle>
          <DialogDescription className="text-sm text-zinc-400">
            {results.length ? 'Accepted actions can take a few minutes to finish.' : review
              ? 'Connections can drop during shutdown or restart. Stopped machines remain billable.'
              : 'Manage up to 12 supported machines at once. Viewers can see shared status. Operators can change power.'}
          </DialogDescription>
        </DialogHeader>
        {!review && !results.length && <>
          <div className="flex items-center gap-2 flex-wrap text-xs">
            <span className="text-zinc-400">Your account ID</span>
            <button type="button" title="Copy account ID" className="text-sky-300 break-all text-left font-mono"
              onClick={async()=>{ if(await copyToClipboard(owner)) toast.success('Account ID copied'); else toast.error('Copy the ID manually'); }}>
              {owner} <Copy size={13} className="inline"/>
            </button>
          </div>
          <div className="flex gap-2 flex-wrap">
            <input className="flex-1 min-w-32 h-10 rounded-lg bg-black/30 border border-white/15 px-3 text-sm"
              aria-label="Filter machines" placeholder="Find a machine" value={filter} onChange={e=>setFilter(e.target.value)}/>
            <select aria-label="Power action" value={action} className="h-10 rounded-md border px-3 text-[13px]" onChange={event=>{
              setAction(event.target.value as Action); setSelected([]);
            }}>
              {Object.entries(names).map(([key, value])=><option key={key} value={key}>{value}</option>)}
            </select>
            <button className={secondary} disabled={loading} onClick={()=>{reset();refresh();void load()}} aria-label="Refresh shared machines">
              <RefreshCw className={loading?'animate-spin':''} size={15}/>
            </button>
          </div>
        </>}
        {error && !results.length && <p role="alert" className="text-sm text-amber-300">{error}</p>}
        <div className="max-h-[43dvh] overflow-auto divide-y divide-white/[.07] border-y border-white/10">
          {review || results.length ? selected.map(row=>{
            const result=results.find(r=>r.id===row.id);
            return <div key={row.id} className="flex gap-3 justify-between items-center py-3 text-sm">
              <span className="break-all font-medium">{row.name}</span>
              <span className={result?.outcome==='failed'?'text-amber-300':'text-zinc-300'}>{result?.message ?? names[action]}</span>
            </div>;
          }) : machines.map(row=>{
            const checked=selected.some(s=>s.id===row.id);
            const allowed=row.role!=='viewer' && row.status===(action==='start'?'stopped':'running');
            return <label key={row.id} className="flex gap-3 px-2 py-3 items-center text-sm has-checked:bg-sky-400/[.07] hover:bg-white/[.03]">
              <input type="checkbox" checked={checked} disabled={!allowed || (!checked && selected.length>=12)}
                onChange={e=>setSelected(e.target.checked ? [...selected,row] : selected.filter(s=>s.id!==row.id))}
                className="size-4 accent-sky-400" />
              <span className="flex-1 min-w-0"><span className="block break-all font-medium">{row.name}</span>
                <span className="text-xs text-zinc-400 capitalize">{row.role} · {row.location || 'Region unknown'}</span></span>
              <StateBadge value={row.status}/>
            </label>;
          })}
          {!machines.length && !review && !results.length && <p className="py-6 text-zinc-400 text-sm">{loading ? 'Loading shared machines…' : 'No matching machines.'}</p>}
        </div>
        <div className="flex items-center gap-3 justify-end flex-wrap">
          {results.length ? <button type="button" className={primary} onClick={()=>{reset();void load();}}>Back to fleet</button> : <>
            {review && <button type="button" className={secondary} disabled={busy} onClick={()=>setReview(false)}>Back</button>}
            <button type="button" className={primary+' disabled:opacity-50'} disabled={!selected.length || disabled || busy} onClick={()=>review ? void submit() : setReview(true)}>
              {busy && <Loader2 size={15} className="animate-spin"/>}
              {review ? names[action] : 'Review'} {selected.length} {selected.length===1?'machine':'machines'}
            </button>
          </>}
        </div>
      </DialogContent>
    </Dialog>
  );
}
