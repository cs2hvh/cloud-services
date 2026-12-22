'use client';

import { useCallback, useEffect, useState } from 'react';
import { Loader2, RefreshCw, ShieldCheck } from 'lucide-react';
import type { ServerData } from './types';

type Guard = {
  enabled: boolean;
  revision: string | null;
  deleting: boolean;
  canEnable: boolean;
};

const buttonClass = 'inline-flex min-h-9 items-center justify-center gap-2 rounded-md border border-white/15 px-3 text-xs font-medium text-white/80 hover:bg-white/5 focus-visible:outline focus-visible:outline-sky-400 disabled:opacity-40';

export function VpsDeletionProtection({ server }: { server: ServerData }) {
  return <ProtectionControl key={server.id} server={server} />;
}

function ProtectionControl({ server }: { server: ServerData }) {
  const [guard, setGuard] = useState<Guard | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');

  const request = useCallback(async (body?: object, signal?: AbortSignal) => {
    setBusy(true);
    setError('');
    try {
      const response = await fetch(`/api/services/compute/vms/${server.id}/deletion-protection`, {
        cache: 'no-store', signal,
        ...(body && { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      });
      const next = await response.json();
      if (signal?.aborted) return;
      if (!response.ok || !next.ok || typeof next.enabled !== 'boolean' ||
          (next.enabled ? typeof next.revision !== 'string' || !next.revision : next.revision !== null)) {
        throw new Error('Unconfirmed protection state');
      }
      setGuard(next);
    } catch {
      if (!signal?.aborted) {
        setGuard(null);
        setError(body ? 'Could not confirm the change. Refresh to check protection.' : 'Protection status is unavailable.');
      }
    } finally {
      if (!signal?.aborted) {
        setName('');
        setConfirming(false);
        setBusy(false);
      }
    }
  }, [server.id]);

  useEffect(() => {
    const controller = new AbortController();
    void request(undefined, controller.signal);
    return () => controller.abort();
  }, [request]);

  const status = busy ? 'Checking…' : !guard ? 'Unknown' : guard.deleting
    ? 'Deletion pending' : guard.enabled ? 'On' : guard.canEnable ? 'Off' : 'Unavailable';
  const canChange = guard && !guard.deleting && (guard.enabled || guard.canEnable);

  return (
    <section aria-label="Deletion protection" className="rounded-lg border border-white/10 bg-[#111216] p-5 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex gap-3 flex-1 min-w-[185px]">
          <ShieldCheck aria-hidden className={`mt-0.5 h-5 w-5 shrink-0 ${guard?.enabled ? 'text-emerald-400' : 'text-white/55'}`} />
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold text-white">Deletion protection</h3>
              <span role="status" className={`rounded border px-2 py-0.5 text-xs ${guard?.enabled && !busy ? 'border-emerald-400/25 text-emerald-300' : 'border-white/10 text-white/65'}`}>
                {status}
              </span>
            </div>
            <p className="mt-1.5 max-w-xl text-xs text-white/60 leading-relaxed">
              Blocks server deletion through your dashboard and API. Rebuilds, operator actions and billing enforcement still apply.
            </p>
            {guard?.deleting && <p className="mt-2 text-xs text-amber-200">A deletion request is pending. Check server status before retrying.</p>}
            {error && <p role="alert" className="mt-2 text-xs text-amber-200">{error}</p>}
          </div>
        </div>
        {!confirming && (
          <div className="flex items-center gap-2">
            <button type="button" aria-label="Refresh deletion protection" className={buttonClass}
              disabled={busy} onClick={() => void request()}>
              {busy ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
            </button>
            {canChange && (
              <button type="button" className={buttonClass} disabled={busy} onClick={() => setConfirming(true)}>
                {guard.enabled ? 'Turn off protection' : 'Turn on protection'}
              </button>
            )}
          </div>
        )}
      </div>
      {confirming && guard && (
        <form className="space-y-3 border-t border-white/10 pt-4" onSubmit={event => {
          event.preventDefault();
          if (busy || !canChange || (guard.enabled && name !== server.name)) return;
          void request(guard.enabled
            ? { enabled: false, revision: guard.revision, confirm: name }
            : { enabled: true });
        }}>
          {guard.enabled ? (
            <label className="block text-xs text-white/75">
              Type <strong className="font-mono text-white">{server.name}</strong> to allow deletion again.
              <input value={name} autoComplete="off" spellCheck={false} disabled={busy} onChange={e => setName(e.target.value)}
                className="mt-2 block h-9 w-full max-w-md rounded-md border border-white/15 bg-black/20 px-3 font-mono text-sm text-white focus:border-sky-400" />
            </label>
          ) : (
            <p className="text-sm text-white/75">Protect <strong>{server.name}</strong> against accidental deletion?</p>
          )}
          <div className="flex flex-wrap gap-2">
            <button type="submit" className={buttonClass} disabled={busy || (guard.enabled && name !== server.name)}>
              {busy ? 'Saving…' : guard.enabled ? 'Confirm turn off' : 'Confirm protection'}
            </button>
            <button type="button" className={buttonClass} disabled={busy} onClick={() => { setConfirming(false); setName(''); }}>Cancel</button>
          </div>
        </form>
      )}
    </section>
  );
}
