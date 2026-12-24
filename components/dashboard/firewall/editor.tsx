'use client';

import Link from 'next/link';
import { useRef, useState } from 'react';
import { firewallCommand, policySchema, protectedCount, type Command, type Detail, type Policy } from '@/lib/services/networking/firewalls/policy';
import { api, field, Pending, root, useInventory } from './client';
import { RuleList, RulePreview, smallButton } from './rules';

const defaultPolicy: Policy = { name: 'Public firewall', inbound_policy: 'DROP', outbound_policy: 'ACCEPT', inbound: [], outbound: [] };
const labels: Record<Command['action'], string> = {
  create:'Create firewall', update:'Apply changes', enable:'Enable firewall', disable:'Disable firewall',
  delete:'Delete firewall', reapply:'Reapply rules', restore:'Restore assignment', rollback:'Restore rules',
};
const notes: Record<Command['action'], string> = {
  create:'This creates and assigns a dedicated policy. Check the rules before starting your VM.',
  update:'The new policy replaces both rule lists. Access to running services can change at the next boot.',
  enable:'Rules will be enforced again at the next boot.',
  disable:'Disabling the firewall may expose all services on this device. Recovery access remains your responsibility.',
  delete:'This permanently removes the dedicated policy and its device assignment. Services may become publicly accessible.',
  reapply:'This submits the current rules for asynchronous application. Check VM activity to verify completion.',
  restore:'Reconnect the verified policy to its original stopped VM. No other policy will be displaced.',
  rollback:'Replace the current rules with this saved revision. Current management and recovery requirements still apply.',
};

function Form({ detail, reload }: { detail: Detail; reload: (message: string, warning?: boolean) => void }) {
  const { machine, capabilities: flags, stopped, verified, restore, blocked, history } = detail;
  const vmPath = '/dashboard/services/compute/vps/' + machine.id;
  const initial = detail.policy ?? defaultPolicy;
  const existing = machine.policy;
  const [policy, setPolicy] = useState<Policy>(initial);
  const [version, setVersion] = useState<number | null>(null);
  const [paste, setPaste] = useState('');
  const [importError, setImportError] = useState('');
  const [action, setAction] = useState<Command['action'] | null>(null);
  const [name, setName] = useState('');
  const [ack, setAck] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submitted = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const count = protectedCount(policy) + policy.inbound.length + policy.outbound.length;
  const editable = verified && stopped && machine.included && !restore && (!existing || existing.enabled);
  const parsed = policySchema.safeParse(policy);
  const dirty = JSON.stringify(policy) !== JSON.stringify(initial);
  const saved = history.find(row => row.version === version);
  const preview = action === 'rollback' ? saved?.policy : action === 'update' || action === 'create' ? policy : detail.policy;

  function download() {
    if (!parsed.success) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(parsed.data, null, 2)], { type: 'application/json' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'firewall-' + machine.id + '.json';
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function previewImport() {
    try {
      const draft = policySchema.parse(JSON.parse(paste));
      if ((draft.inbound_policy === 'ACCEPT' && !flags.allowOpenInbound) ||
          (draft.outbound_policy === 'DROP' && !flags.allowRestrictedOutbound)) {
        setImportError('This machine does not allow the selected default policies.');
        return;
      }
      setPolicy(draft); setPaste(''); setImportError('');
    } catch {
      setImportError('Invalid policy. Paste a complete exported rules file without machine or provider references.');
    }
  }

  function confirm(next: Command['action']) {
    setAck(false); setName(''); setError(''); setAction(next);
    dialog.current?.showModal();
  }
  function close() {
    if (submitted.current) return;
    dialog.current?.close();
    setAction(null);
  }
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (submitted.current || !action || !ack || name !== machine.name) return;
    const command = firewallCommand.safeParse({
      action, name, acknowledged: true,
      ...(existing && { key: existing.key, revision: existing.revision }),
      ...((action === 'create' || action === 'update') && { policy }),
      ...(action === 'rollback' && { version }),
    });
    if (!command.success) { setError('Check rule names, protocols, ports and network ranges.'); return; }
    submitted.current = true;
    setBusy(true);
    setError('');
    try {
      const response = await fetch(api + '/' + machine.id, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(command.data),
      });
      const result = await response.json();
      if (!response.ok) {
        if (response.status >= 500) {
          reload(result.message ?? 'Change unconfirmed. Check inventory before retrying.', true);
          return;
        }
        setError(result.message ?? 'The change was declined. Refresh to check the current policy.');
        setAck(false);
        return;
      }
      if (!result.data?.confirmed && !result.data?.pending) throw new Error();
      reload(result.data.pending ? 'Reapplication requested. Check VM activity and allow three minutes before further changes.' :
        action === 'delete' ? 'Firewall deleted.' : 'Firewall change verified.');
    } catch {
      reload('The result was not confirmed. Check current assignments before retrying.', true);
    } finally {
      submitted.current = false;
      setBusy(false);
    }
  }

  return <>
    <header className="mb-7 flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0">
        <h1 className="break-words text-[30px] font-semibold leading-tight tracking-tight sm:text-[34px]">
          {existing ? existing.name : 'Create firewall'}
        </h1>
        <p className="mt-2 break-words text-[13px] text-zinc-400">
          <Link href={vmPath + '#networking'} className="text-[#58b8ff] hover:underline">{machine.name}</Link> · {machine.region} · {machine.status}
        </p>
      </div>
      <button type="button" className="vm-command" disabled={busy} onClick={() => {
        if (!dirty || window.confirm('Discard the draft and refresh the live assignment?')) reload('');
      }}>Refresh</button>
    </header>

    {blocked && <p className="vm-panel mb-5 p-4 text-sm text-amber-200" role="alert">{blocked}</p>}
    {verified && !stopped && <p role="status" className="vm-panel mb-5 p-4 text-sm text-zinc-300">
      Read only while the VM is online or changing state. <Link className="text-[#58b8ff]" href={vmPath}>Stop the VM</Link> and refresh here to make changes.
    </p>}
    {verified && !machine.included && <p role="status" className="vm-panel mb-5 p-4 text-sm text-amber-200">
      Ask support to verify your management IP, port and recovery access before configuring this policy.
    </p>}
    {restore && <p className="vm-panel mb-5 p-4 text-sm text-amber-200">The original assignment is detached. Its approved recovery is available below.</p>}

    <div className="grid min-w-0 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_310px]">
      <div className="@container min-w-0 space-y-7">
        {verified && (detail.policy || editable) ? <>
          <section className="vm-panel grid min-w-0 gap-4 p-4 @[600px]:grid-cols-[1.3fr_1fr_1fr]">
            <label className="min-w-0 space-y-2"><span className="vm-caption block">Policy name</span>
              <input className={field} disabled={!editable} value={policy.name} maxLength={32} onChange={event => setPolicy({ ...policy, name: event.target.value })}/>
            </label>
            {(['inbound_policy','outbound_policy'] as const).map(key => (
              <label key={key} className="min-w-0 space-y-2">
                <span className="vm-caption block">{key === 'inbound_policy' ? 'Inbound' : 'Outbound'} default</span>
                <select className={field} value={policy[key]} disabled={!editable}
                  onChange={e => setPolicy({ ...policy, [key]: e.target.value })}>
                  <option value="ACCEPT" disabled={key === 'inbound_policy' && !flags.allowOpenInbound}>Allow</option>
                  <option value="DROP" disabled={key === 'outbound_policy' && !flags.allowRestrictedOutbound}>Drop</option>
                </select>
              </label>
            ))}
            <p className="text-xs leading-5 text-zinc-400 @[600px]:col-span-3">
              Defaults apply when no rule matches. Opening inbound traffic or limiting outbound traffic requires prior approval.
            </p>
          </section>
          {(['inbound','outbound'] as const).map(direction => <RuleList key={direction} direction={direction}
            rules={policy[direction]} change={rules => setPolicy({ ...policy, [direction]: rules })}
            managementPort={flags.managementPort} disabled={!editable} full={count >= 25} outboundRestricted={policy.outbound_policy === 'DROP'} />)}
        </> : <section className="vm-panel p-5 text-sm leading-6 text-zinc-300">
          <h2 className="vm-section-title mb-2">Assignment</h2>
          {existing ? 'Editing is blocked until the device and policy can be verified.' : 'No dedicated policy has been registered for this VM.'}
          <Link href={vmPath + '#networking'} className="mt-4 block text-[#58b8ff]">Open VM networking →</Link>
        </section>}

        {verified && existing && <section className="vm-panel p-5">
          <h2 className="vm-section-title">Version history</h2>
          <p className="mt-2 text-xs leading-5 text-zinc-400">The latest ten previous versions saved through this editor are available here.</p>
          <div className="mt-3 divide-y divide-white/10">
            {history.map(row => <div key={row.version} className="flex flex-wrap items-center justify-between gap-3 py-3 text-[13px]">
              <span>Version {row.version} · {new Date(row.updated).toLocaleString()}</span>
              <button className={smallButton} onClick={() => setVersion(row.version === version ? null : row.version)}>
                {row.version === version ? 'Close' : 'Preview version ' + row.version}
              </button>
            </div>)}
          </div>
          {!history.length && <p className="text-[13px] text-zinc-300">No earlier saved versions.</p>}
          {saved && <div className="mt-4 space-y-3 bg-black/25 p-4">
            <p className="text-sm font-medium">Version {saved.version} · {saved.policy.name}</p>
            <RulePreview policy={saved.policy}/>
            <button className="vm-command" disabled={!editable || dirty} onClick={() => confirm('rollback')}>Restore version {saved.version}</button>
          </div>}
        </section>}
      </div>
      <aside className="vm-panel min-w-0 space-y-4 p-5 lg:sticky lg:top-6">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-base font-semibold">Policy summary</h2>
          <span className="vm-caption">{!verified ? 'Unverified' : restore ? 'Detached' : !existing ? 'Draft' : existing.enabled ? 'Enabled' : 'Disabled'}</span>
        </div>
        <dl className="divide-y divide-white/10 text-[13px]">
          {[
            ['VM',machine.name], ['Assignment',detail.target ?? 'Unconfirmed'],
            ['Current version',existing?.version ?? '—'],
            ['Rules',verified && (existing || editable) ? count + ' of 25' : '—'],
            ['Recovery',flags.managementPort ? 'TCP ' + flags.managementPort : 'Setup required'],
          ].map(([title,value]) => <div key={title} className="flex flex-wrap justify-between gap-1 py-2.5">
            <dt className="text-zinc-400">{title}</dt><dd className="break-all font-medium">{value}</dd>
          </div>)}
        </dl>
        {editable && <>
          {!parsed.success && <p role="alert" className="text-xs leading-5 text-amber-200">
            {parsed.error.issues[0].path.join(' · ')} {parsed.error.issues[0].message}
          </p>}
          <button className="vm-command vm-command-primary w-full" disabled={!parsed.success || (!!existing && !dirty)}
            onClick={() => confirm(existing ? 'update' : 'create')}>Review {existing ? 'changes' : 'firewall'}</button>
          {dirty && <button className="vm-command w-full" onClick={() => setPolicy(initial)}>Discard changes</button>}
        </>}
        {verified && (detail.policy || editable) && <details className="border-t border-white/10 pt-3 text-[13px]">
          <summary className="cursor-pointer font-medium">Import or export rules</summary>
          <p className="my-3 text-xs leading-5 text-zinc-400">
            The file contains your rules and CIDRs. Device assignments, version history and protected recovery rules stay with this VM.
          </p>
          <button className={smallButton} disabled={!parsed.success} onClick={download}>Download JSON</button>
          {editable && <>
            <textarea aria-label="Paste firewall JSON" className={field + ' my-3 min-h-24 py-2 font-mono text-xs'}
              value={paste} maxLength={500000} placeholder="Paste exported policy JSON"
              onChange={event => { setPaste(event.target.value); setImportError(''); }}/>
            <button type="button" className={smallButton} onClick={previewImport} disabled={!paste.trim()}>Load as draft</button>
            {importError && <p role="alert" className="mt-2 text-xs text-amber-200">{importError}</p>}
          </>}
        </details>}
        {existing && verified && stopped && <div className="space-y-2 border-t border-white/10 pt-4">
          {restore ? <button className="vm-command w-full" onClick={() => confirm('restore')}>Restore assignment</button> : <>
            {editable && <button className="vm-command w-full" disabled={dirty} onClick={() => confirm('reapply')}>Reapply rules</button>}
            {machine.included && (!existing.enabled || flags.allowDisable) && (
              <button className="vm-command w-full" disabled={dirty} onClick={() => confirm(existing.enabled ? 'disable' : 'enable')}>
                {existing.enabled ? 'Disable' : 'Enable'} firewall
              </button>)}
            <button className="w-full rounded-[3px] border border-rose-400/30 py-2 text-[13px] text-rose-300 disabled:opacity-40"
              disabled={dirty} onClick={() => confirm('delete')}>Delete firewall</button>
          </>}
        </div>}
        <Link href={vmPath + '#activity'} className="block text-xs text-[#58b8ff]">VM activity →</Link>
      </aside>
    </div>

    <dialog ref={dialog} aria-labelledby="policy-confirm-title" onCancel={event => { if (busy) event.preventDefault(); else setAction(null); }}
      className="m-auto max-h-[90dvh] w-[min(520px,calc(100%-2rem))] overflow-y-auto rounded-[4px] border border-white/15 bg-[#111216] p-5 text-white backdrop:bg-black/75">
      {action && <form className="space-y-4" onSubmit={submit}>
        <h2 className="vm-section-title" id="policy-confirm-title">{labels[action]}?</h2>
        <p className="text-sm leading-6 text-zinc-300">{notes[action]}</p>
        {preview && <div className="max-h-52 overflow-auto bg-black/30 p-4">
          <p className="mb-2 text-sm font-semibold">{preview.name}</p>
          <RulePreview policy={preview}/>
        </div>}
        <label className="block break-words text-sm">
          Enter <strong>{machine.name}</strong> to confirm
          <input autoComplete="off" className={field + ' mt-2'} aria-label="Confirm VM name" disabled={busy} value={name} onChange={e=>setName(e.target.value)} />
        </label>
        <label className="flex items-start gap-2 text-[13px] leading-5 text-zinc-300">
          <input type="checkbox" className="mt-1" checked={ack} disabled={busy} onChange={e=>setAck(e.target.checked)}/>
          I understand how this affects traffic and have a recovery path.
        </label>
        {error && <p role="alert" className="text-sm text-rose-300">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className="vm-command" disabled={busy} onClick={close}>Cancel</button>
          <button type="submit" className={'vm-command ' + (action === 'delete' || action === 'disable' ? '!bg-rose-700 !text-white' : 'vm-command-primary')}
            disabled={busy || !ack || name !== machine.name}>{busy ? 'Verifying…' : labels[action]}</button>
        </div>
      </form>}
    </dialog>
  </>;
}

export function FirewallEditor({ id }: { id: number }) {
  const [revision,setRevision] = useState(0);
  const [notice,setNotice] = useState({ message:'', warning:false });
  const result = useInventory<Detail>(api + '/' + id, revision);
  function reload(message: string, warning = false) {
    setNotice({ message, warning });
    setRevision(v => v + 1);
  }
  return <div className="vm-page">
    <Link href={root} className="vm-caption mb-4 inline-block hover:text-sky-300">← All firewalls</Link>
    {notice.message && <p role={notice.warning ? 'alert' : 'status'} className={'mb-5 text-sm ' + (notice.warning ? 'text-amber-300' : 'text-sky-300')}>{notice.message}</p>}
    {result?.data ? <Form key={revision} detail={result.data} reload={reload} /> :
      <Pending message={result?.error} retry={() => reload('')}/>}
  </div>;
}
