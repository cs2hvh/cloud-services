'use client';

import { useEffect, useState } from 'react';
import { Check, CircleAlert, Download, Loader2, RefreshCw } from 'lucide-react';
import { VpsFirewall } from './vps-firewall';
import { toast } from 'sonner';
import type { VMEvent, SettingsChange, VMSettings, Transfer } from '@/lib/services/compute/providers/linode/management';
import { formatBytes, type ServerData } from './types';

const card = "rounded-xl border border-white/10 bg-[#101216] p-4 sm:p-5";
const field = "min-w-0 h-10 rounded-lg border border-white/15 bg-[#0a0b0f] px-3 text-sm text-zinc-100 focus:border-sky-400 focus:outline-none";
const button = "inline-flex items-center justify-center gap-2 h-10 rounded-lg border border-sky-400/25 bg-sky-400/10 px-4 text-sm font-medium text-sky-300 transition-colors hover:bg-sky-400/20 disabled:opacity-50";
const subtle = "mt-1 text-sm leading-5 text-zinc-400";
const caption = "text-xs font-medium text-zinc-400";

function useView<T>(id: number, query: string) {
  const [source, setSource] = useState<{ key: string; data?: T; error?: string }>();
  const [refresh, setRefresh] = useState(0);
  const key = `${id}/management?view=${query}`;
  useEffect(() => {
    const controller = new AbortController();
    setSource(undefined);
    fetch(`/api/services/compute/vms/${key}`, { cache: 'no-store', signal: controller.signal })
      .then(async response => {
        const json = await response.json();
        if (controller.signal.aborted) return;
        if (response.ok && json.data != null) setSource({ key, data: json.data });
        else setSource({ key, error: json.message || 'Unable to load this information.' });
      }).catch(() => {
        if (!controller.signal.aborted) setSource({ key, error: 'Could not reach the server.' });
      });
    return () => controller.abort();
  }, [key, refresh]);
  const retry = () => setRefresh(n => n + 1);
  const active = source?.key === key ? source : undefined;
  const placeholder = active?.error
    ? <div role="alert" className="flex items-center gap-3 flex-wrap text-sm text-amber-200"><CircleAlert size={16}/>{active.error}<button type="button" className={button} onClick={retry}>Retry</button></div>
    : <p role="status" className="flex items-center gap-2 text-sm text-zinc-400"><Loader2 className="animate-spin" size={16}/>Loading…</p>;
  return { data: active?.data, retry, placeholder };
}

async function saveChange(id: number, change: SettingsChange) {
  const response = await fetch(`/api/services/compute/vms/${id}/management`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.data?.saved) throw new Error(result?.message || 'Unable to confirm this change.');
  return result.data;
}

function displayTime(value: string) {
  const date = new Date(/Z$|[+-]\d\d:\d\d$/.test(value) ? value : value + 'Z');
  return Number.isNaN(date.getTime()) ? 'Unknown' : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function ActivityTab({ server }: { server: ServerData }) {
  const { data, retry, placeholder } = useView<VMEvent[]>(server.id, 'activity');
  const [filter, setFilter] = useState('all');
  const rows = data?.filter(row => filter === 'all' || row.status === filter) ?? [];
  const csv = ['timestamp_utc,operation,status,duration_seconds,progress_percent', ...rows.map(row =>
    [row.created, row.action, row.status, row.duration, row.progress].join(','))].join('\r\n');
  return (
    <section className={card}>
      <div className="flex flex-wrap items-center justify-between gap-4 mb-5">
        <div>
          <h2 className="font-semibold text-base">Activity history</h2>
          <p className={subtle}>Up to 100 recent server events. Times shown in your local timezone.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <select aria-label="Filter by event status" className={field} value={filter} onChange={e => setFilter(e.target.value)}>
            <option value="all">All statuses</option>
            {Array.from(new Set(data?.map(row => row.status))).map(status => <option key={status} value={status}>{status}</option>)}
          </select>
          <button type="button" className={button} onClick={retry} aria-label="Refresh history"><RefreshCw size={15}/></button>
          {rows.length > 0 && <a className={button} href={`data:text/csv;charset=utf-8,${encodeURIComponent(csv)}`} download={`vm-${server.id}-events.csv`}><Download size={15}/>Export CSV</a>}
        </div>
      </div>
      {!data ? placeholder : !rows.length ? <p className={subtle}>No events to show for this selection.</p> :
        <ol className="divide-y divide-white/[.07] border-t border-white/[.08]">
          {rows.map((row, index) => (
            <li key={row.created + index} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-4">
              <span className={`h-2 w-2 rounded-full ${row.status === 'failed' ? 'bg-rose-400' : ['finished', 'completed', 'successful'].includes(row.status) ? 'bg-emerald-400' : 'bg-sky-400'}`} />
              <div className="flex-1 min-w-32"><div className="text-sm font-semibold">{row.action}</div>
                <time className={caption} dateTime={row.created}>{displayTime(row.created)}</time>
              </div>
              {row.duration != null && <span className="text-xs font-mono text-zinc-500">{Math.round(row.duration)}s</span>}
              <span className="rounded-md bg-white/5 px-2 py-1 capitalize text-xs text-zinc-200">
                {row.status.replaceAll('_', ' ')}{['started','in_progress'].includes(row.status) && row.progress != null ? ` · ${row.progress}%` : ''}
              </span>
            </li>
          ))}
        </ol>}
    </section>
  );
}

const days = ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'] as const;
const utcTime = (hour: number) => String(hour % 24).padStart(2, '0') + ':00';

export function ServerPreferences({ server, schedule = false }: { server: ServerData; schedule?: boolean }) {
  const { data, retry, placeholder } = useView<VMSettings>(server.id, 'settings');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const blocked = saving || !['running', 'stopped'].includes(server.status);
  async function submit(change: SettingsChange) {
    setSaving(true);
    setError('');
    try {
      await saveChange(server.id, change);
      toast.success('Server settings saved');
      retry();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to save settings.');
    } finally { setSaving(false); }
  }
  const notice = error ? <p role="alert" className="mt-3 text-sm text-amber-200">{error}</p> : null;
  if (!data) return <section className={card}>{placeholder}</section>;
  if (schedule) {
    const backup = data.backups;
    return (
      <section className={card}>
        <h3 className="font-semibold">Backup schedule</h3>
        <p className={subtle}>Choose the daily two-hour window in UTC and the weekly restore point to retain.</p>
        {backup.last_successful && <p className="text-xs text-emerald-300 mt-2">Last successful backup · {displayTime(backup.last_successful)}</p>}
        <form className="flex flex-wrap gap-3 items-end mt-4" onSubmit={event => {
          event.preventDefault();
          const values = new FormData(event.currentTarget);
          const day = days.find(d => d === values.get('day'));
          if (day) submit({ action: 'schedule', day, window: String(values.get('window')) });
        }}>
          <label className={caption}>Retention day
            <select required className={field + ' block mt-2'} name="day" defaultValue={days.find(d => d === backup.day) ?? ''}>
              <option value="" disabled>Choose day</option>
              {days.map(day => <option key={day}>{day}</option>)}
            </select>
          </label>
          <label className={caption}>Backup window
            <select required className={field + ' block mt-2'} name="window" defaultValue={backup.window?.startsWith('W') ? backup.window : ''}>
              <option value="" disabled>Choose window</option>
              {Array.from({length:12}, (_,i) => <option key={i} value={'W'+i*2}>{utcTime(i*2)} – {utcTime(i*2+2)} UTC</option>)}
            </select>
          </label>
          <button className={button} disabled={blocked || !backup.enabled}>Save schedule</button>
        </form>
        {notice}
      </section>
    );
  }

  return (
    <section className={card}>
      <h3 className="font-semibold">Operations</h3>
      <div className="divide-y divide-white/10">
        <form className="flex flex-wrap items-end justify-between gap-3 py-4" onSubmit={event => {
          event.preventDefault();
          const tags = String(new FormData(event.currentTarget).get('tags')).split(',').map(t => t.trim()).filter(Boolean);
          if (tags.length > 12 || tags.some(t => !/^[a-z0-9][a-z0-9_.-]{0,31}$/i.test(t))) {
            setError('Use up to 12 tags of 1–32 characters. Start with a letter or number and use letters, numbers, dots, underscores or hyphens.');
            return;
          }
          submit({ action: 'tags', tags });
        }}>
          <label className="flex-1 min-w-44 text-sm">Server tags
            <input name="tags" className={field + ' block w-full mt-2'} defaultValue={data.tags.join(', ')} placeholder="production, web, europe" />
          </label>
          <button disabled={blocked} className={button}>Save tags</button>
        </form>
        <div className="flex flex-wrap gap-4 items-center justify-between py-4">
          <div className="max-w-xl"><h4 className="text-sm font-medium">Automatic restart</h4>
            <p className={subtle}>Restart this server after an unexpected shutdown. Shut it down from this panel to keep it off.</p>
          </div>
          {data.watchdog === null ? <span className={caption}>Unavailable</span> :
            <button type="button" role="switch" aria-label="Automatic restart" aria-checked={data.watchdog}
              disabled={blocked} className={button} onClick={() => submit({ action: 'watchdog', enabled: !data.watchdog })}>
              {data.watchdog && <Check size={15}/>}{data.watchdog ? 'Enabled' : 'Disabled'}
            </button>}
        </div>
        <form className="flex flex-wrap items-center justify-between gap-4 pt-4" onSubmit={event => {
          event.preventDefault();
          const policy = new FormData(event.currentTarget).get('policy');
          if (policy === 'restart' || policy === 'migrate') submit({ action: 'maintenance', policy });
        }}>
          <div><h4 className="text-sm font-medium">Host maintenance</h4>
            <p className={subtle}>Set a preference for future host maintenance. A restart causes downtime.</p></div>
          <div className="flex flex-wrap gap-2">
            <select name="policy" required aria-label="Maintenance policy" className={field} defaultValue={data.maintenance ?? ''}>
              <option value="" disabled>Choose policy</option>
              <option value="migrate">Prefer migration</option>
              <option value="restart">Power off and restart</option>
            </select>
            <button disabled={blocked} className={button}>Save policy</button>
          </div>
        </form>
      </div>
      {notice}
    </section>
  );
}

export function ReverseDNS({ id, address, value, refresh }: { id: number; address: string; value: string | null; refresh: () => void }) {
  const [edit, setEdit] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function save(hostname: string | null) {
    setBusy(true);
    setError('');
    try {
      await saveChange(id, { action: 'reverse_dns', address, hostname });
      setEdit(false);
      toast.success('Reverse DNS updated');
      refresh();
    } catch (e) { setError(e instanceof Error ? e.message : 'Unable to update reverse DNS.'); }
    finally { setBusy(false); }
  }
  return <div className="px-5 pb-4">
    {!edit ? <button className="text-sm text-sky-300 hover:text-sky-200" onClick={() => setEdit(true)}>Edit reverse DNS</button> :
      <form className="space-y-3 border-t border-white/10 pt-3" onSubmit={event => {
        event.preventDefault();
        save(String(new FormData(event.currentTarget).get('hostname')).trim());
      }}>
        <p className={subtle}>The hostname must already resolve to {address}.</p>
        <div className="flex items-center gap-2 flex-wrap">
          <input aria-label="Reverse DNS hostname" className={field + ' flex-1'} maxLength={253} name="hostname" defaultValue={value ?? ''} placeholder="web.example.org" required/>
          <button className={button} disabled={busy}>Save</button>
          {value && !address.includes(':') && <button type="button" className={button} disabled={busy} onClick={() => save(null)}>Restore default</button>}
          <button type="button" className="text-sm text-zinc-400 px-2" disabled={busy} onClick={() => { setEdit(false); setError(''); }}>Cancel</button>
        </div>
        {error && <p role="alert" className="text-sm text-amber-200">{error}</p>}
      </form>}
  </div>;
}

function TransferHistory({server}: {server: ServerData}) {
  const current = new Date().toISOString().slice(0, 7);
  const [month, setMonth] = useState(current);
  const { data, placeholder } = useView<Transfer>(server.id, 'transfer&month=' + month);
  return <div className={card}>
    <div className="flex items-center justify-between flex-wrap gap-2 mb-4">
      <h3 className="font-semibold">Monthly traffic</h3>
      <input type="month" aria-label="Traffic month" value={month} min={server.created_at.slice(0,7)} max={current}
        className={field + ' [color-scheme:dark]'} onChange={event => {
          if (event.target.value && event.target.validity.valid) setMonth(event.target.value);
        }}/>
    </div>
    {!data ? placeholder : <div className="flex flex-wrap justify-between gap-3">
      {[['Inbound', data.bytes_in], ['Outbound', data.bytes_out], ['Total', data.bytes_total]].map(([label, bytes]) => (
        <div key={label}><span className={caption}>{label}</span>
          <div className="text-lg font-semibold tabular-nums">{formatBytes(Number(bytes))}</div>
        </div>
      ))}
    </div>}
    <p className={subtle}>Traffic in both directions can differ from metered transfer.</p>
  </div>;
}

export function NetworkExtras({server}: {server: ServerData}) {
  return <div className="grid gap-4 xl:grid-cols-2"><TransferHistory server={server}/><VpsFirewall server={server}/></div>;
}
