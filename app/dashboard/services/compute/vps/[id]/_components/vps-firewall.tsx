'use client';

import { useEffect, useState } from 'react';
import { RefreshCw, Shield } from 'lucide-react';
import type { ServerData } from './types';
import type { FirewallSummary } from '@/lib/services/compute/providers/linode/firewall';

const reasons = {
  managed: 'Rule details are restricted to verified customer policies.',
  shared: 'Rule details are hidden for shared policies.',
  default: 'Rule details are managed by the platform.',
  unverified: 'Exclusive assignment could not be verified. Rule details are hidden.',
  dedicated: 'Inspect the active rules here. Eligible policies can be edited under Manage network resources.',
};

function RuleList({ direction, details }: {
  direction: 'inbound' | 'outbound'; details: NonNullable<FirewallSummary['details']>;
}) {
  const rules = details[direction];
  return (
    <div className="mt-4">
      <h5 className="mb-1.5 text-sm font-medium capitalize text-zinc-200">{direction} rules</h5>
      {!rules ? <p>Rules unavailable.</p> : !rules.length ? <p>No explicit rules reported.</p> : (
        <ol className="divide-y divide-white/10">
          {rules.map((rule, i) => (
            <li key={i} className="flex items-baseline gap-3 py-2">
              <span className="font-mono text-zinc-500">{i + 1}.</span>
              {rule.kind === 'reference' ? <span>Managed rule set</span> :
                rule.kind === 'unavailable' ? <span>Rule detail unavailable</span> : (
                  <div className="min-w-0">
                    <div className="flex flex-wrap gap-x-2 gap-y-1 text-zinc-200">
                      <span className={rule.action === 'Allow' ? 'text-emerald-300' : 'text-amber-300'}>{rule.action}</span>
                      <span className="font-mono">{rule.protocol}</span>
                      {rule.ports !== '—' && <span className="break-all">{rule.ports === 'All' ? 'All ports' : 'Ports ' + rule.ports}</span>}
                    </div>
                    <p className="mt-1">{direction === 'inbound' ? 'Source' : 'Destination'} · {rule.scope}</p>
                  </div>
                )}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function Policies({ id }: { id: number }) {
  const [revision, setRevision] = useState(0);
  const [policies, setPolicies] = useState<FirewallSummary[] | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    fetch(`/api/services/compute/vms/${id}/firewall`, { signal: controller.signal, cache: 'no-store' })
      .then(async response => {
        if (!response.ok) throw new Error();
        const payload = await response.json();
        if (!Array.isArray(payload?.data)) throw new Error();
        if (!controller.signal.aborted) setPolicies(payload.data);
      })
      .catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  }, [id, revision]);

  return (
    <section className="min-w-0 rounded-xl border border-white/10 bg-[#111216] p-5">
      <header className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 font-semibold text-zinc-100"><Shield className="size-4 text-sky-400"/>Cloud firewall</h3>
        {(error || policies) && (
          <button type="button" className="inline-flex items-center gap-1.5 rounded py-1 text-xs text-sky-300 hover:text-sky-200"
            onClick={() => { setError(false); setPolicies(null); setRevision(n => n + 1); }}>
            <RefreshCw className="size-3" />{error ? 'Retry firewall' : 'Refresh firewall'}
          </button>
        )}
      </header>
      {error ? <p role="alert" className="text-sm text-amber-200">Couldn’t verify firewall assignments.</p> :
        !policies ? <p role="status" className="text-sm text-zinc-400">Checking policies…</p> :
        !policies.length ? <p className="text-sm text-zinc-400">No attached firewall was reported.</p> :
        policies.map(({ status, scope, inbound, outbound, ruleCount, details }, i) => (
          <article key={i} className="border-t border-white/10 py-3 text-xs leading-5 text-zinc-400">
            <h4 className="flex flex-wrap items-center gap-2 font-medium text-zinc-100">
              <span className="text-sm">Policy {i + 1}</span>
              <span className={status === 'Enabled' ? 'text-emerald-300' : 'text-amber-300'}>{status}</span>
              {ruleCount !== null && <span>{ruleCount} effective {ruleCount === 1 ? 'rule' : 'rules'}</span>}
            </h4>
            <div className="mt-3 grid grid-cols-2 gap-3">
              <div>Default inbound<div className="text-sm text-zinc-200">{inbound}</div></div>
              <div>Default outbound<div className="text-sm text-zinc-200">{outbound}</div></div>
            </div>
            <p className="mt-3">{reasons[scope]}</p>
            {details && (
              <details className="mt-2">
                <summary className="cursor-pointer text-sky-300">Inspect rules{details.version ? ' · v' + details.version : ''}</summary>
                <RuleList direction="inbound" details={details} />
                <RuleList direction="outbound" details={details} />
              </details>
            )}
          </article>
        ))}
    </section>
  );
}

export function VpsFirewall({ server }: { server: ServerData }) {
  return server.provider === 'linode' ? <Policies key={server.id} id={server.id} /> : null;
}
