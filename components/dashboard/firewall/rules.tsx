'use client';

import { hasPorts, protocols, type Rule, type Policy } from '@/lib/services/networking/firewalls/policy';
import { field } from './client';

export const smallButton = 'rounded-[3px] border border-white/10 px-2.5 py-1.5 text-xs text-zinc-200 hover:border-white/25 hover:bg-white/[.04] disabled:opacity-40 disabled:cursor-not-allowed';
const publicRanges = ['0.0.0.0/0', '::/0'];

function template(label: string, ports: string, protocol: Rule['protocol'] = 'TCP'): Rule {
  return { label, action: 'ACCEPT', protocol, ports, networks: publicRanges };
}
const presets: Record<string, Rule> = {
  HTTP: template('Web HTTP', '80'),
  HTTPS: template('Web HTTPS', '443'),
  'Web server': template('Public web', '80,443'),
  'DNS · TCP': template('DNS TCP', '53'),
  'DNS · UDP': template('DNS UDP', '53','UDP'),
  ICMP: template('Ping', '', 'ICMP'),
};

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <label className="flex min-w-0 flex-col gap-1.5 text-xs font-medium text-zinc-300">{label}{children}</label>;
}

export function RuleList({ direction, rules, change, disabled, full, managementPort, outboundRestricted }: {
  direction: 'inbound' | 'outbound'; rules: Rule[]; change: (next: Rule[]) => void; disabled: boolean;
  full: boolean; managementPort: number | null; outboundRestricted: boolean;
}) {
  const inbound = direction === 'inbound';
  const name = inbound ? 'Inbound' : 'Outbound';
  function replace(index: number, patch: Partial<Rule>) {
    change(rules.map((rule,i) => i === index ? { ...rule, ...patch } : rule));
  }
  function move(index: number, offset: number) {
    const items = [...rules];
    const other = index + offset;
    [items[index], items[other]] = [items[other], items[index]];
    change(items);
  }
  function append(source?: Rule) {
    const next: Rule = source ?? {
      label: name + ' rule', protocol: 'TCP', action: 'ACCEPT', ports: '', networks: [],
    };
    const used = new Set(rules.map(r => r.label.toLowerCase()));
    let label = next.label;
    for (let n = 2; used.has(label.toLowerCase()); n++) label = next.label.slice(0,28) + ' ' + n;
    change([...rules, { ...next, label }]);
  }
  return <section className="min-w-0">
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
      <h2 className="vm-section-title">{name} rules</h2>
      {!disabled && <div className="flex flex-wrap items-center gap-2">
        <select value="" aria-label={name + ' preset'} disabled={full} onChange={event => append(presets[event.target.value])}
          className="h-9 rounded-[3px] border px-3 text-xs">
          <option value="" disabled>Add preset</option>
          {Object.keys(presets).map(key => <option key={key} value={key}>{key}</option>)}
        </select>
        <button type="button" disabled={full} className={smallButton} onClick={() => append()}>Add {direction} rule</button>
      </div>}
    </div>
    <div className="vm-panel divide-y divide-white/[.07]">
      {inbound && <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-[13px]">
        <span>Management · TCP {managementPort ?? '—'} · approved source</span>
        <span className="text-xs text-emerald-300">Protected · always first</span>
      </div>}
      {!inbound && outboundRestricted && <p className="px-4 py-3 text-xs leading-5 text-emerald-300">
        Protected rules allow the management host, DNS, web, DHCP and time synchronization before any custom rules.
      </p>}
      {!rules.length && <p className="p-4 text-[13px] text-zinc-400">No custom {direction} rules. Unmatched traffic uses the default policy.</p>}
      <ol className="divide-y divide-white/[.075]">
        {rules.map((rule,i) => {
          const ruleId = name + ' rule ' + (i+1);
          const numeric = !protocols.some(p => p === rule.protocol);
          return <li key={i} aria-label={ruleId} className="min-w-0 space-y-3 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="vm-caption">Priority {i+1}</span>
              {!disabled && <div className="flex flex-wrap gap-1">
                <button className={smallButton} type="button" disabled={!i} aria-label={'Move ' + ruleId + ' up'} onClick={() => move(i,-1)}>↑</button>
                <button className={smallButton} type="button" disabled={i===rules.length-1} aria-label={'Move ' + ruleId + ' down'} onClick={() => move(i,1)}>↓</button>
                <button className={smallButton} type="button" disabled={full} onClick={() => append(rule)}>Duplicate</button>
                <button className={smallButton} type="button" aria-label={'Remove ' + ruleId} onClick={() => change(rules.filter((_,j) => j !== i))}>Remove</button>
              </div>}
            </div>
            <fieldset className="grid min-w-0 grid-cols-2 gap-3 @[720px]:grid-cols-[1.5fr_1fr_1fr_1.25fr]" disabled={disabled}>
              <legend className="sr-only">{ruleId}</legend>
              <Field label="Rule name">
                <input className={field} value={rule.label} maxLength={32} onChange={e => replace(i,{label:e.target.value})} />
              </Field>
              <Field label="Action">
                <select className={field} value={rule.action} onChange={e => replace(i,{action:e.target.value as Rule['action']})}>
                  <option value="ACCEPT">Allow</option><option value="DROP">Drop</option>
                </select>
              </Field>
              <Field label="Protocol">
                <select value={numeric ? 'custom' : rule.protocol} className={field} onChange={e => {
                  const protocol = e.target.value === 'custom' ? '50' : e.target.value;
                  replace(i,{protocol, ports: hasPorts(protocol) ? rule.ports : ''});
                }}>
                  {protocols.map(p => <option key={p}>{p}</option>)}<option value="custom">IP number</option>
                </select>
              </Field>
              <Field label="Ports">
                <input className={field} disabled={!hasPorts(rule.protocol)} value={rule.ports} maxLength={120} placeholder={hasPorts(rule.protocol) ? 'All ports' : 'N/A'} onChange={e => replace(i,{ports:e.target.value})}/>
              </Field>
              {numeric && <Field label="Protocol number">
                <input inputMode="numeric" placeholder="0–255" className={field} value={rule.protocol} maxLength={3}
                  onChange={e => replace(i,{ protocol:e.target.value, ports:hasPorts(e.target.value) ? rule.ports : '' })}/>
              </Field>}
              <div className="col-span-2">
                <Field label={inbound ? 'Source CIDRs' : 'Destination CIDRs'}>
                  <textarea className={field + ' min-h-16 py-2 font-mono text-xs'} value={rule.networks.join('\n')} rows={2}
                    placeholder="192.0.2.0/24" onChange={e => replace(i,{networks:e.target.value.split(/[\n,]/)})} />
                </Field>
              </div>
              <div className="col-span-2">
                <Field label="Description (optional)">
                  <input className={field} value={rule.description ?? ''} maxLength={100} onChange={e => replace(i,{description:e.target.value})}/>
                </Field>
              </div>
            </fieldset>
          </li>;
        })}
      </ol>
    </div>
    <p className="mt-2 text-xs leading-5 text-white/55">{inbound
      ? 'Rules run from top to bottom. Use one IPv4 or IPv6 CIDR per line. Presets cover both families. Separate ports or ranges with commas.'
      : 'Outbound drops require a specific IPv4 host (/32) and nonessential ports. Blank ports on allow rules match all ports.'}</p>
  </section>;
}

export function RulePreview({ policy }: { policy: Policy }) {
  return <div className="min-w-0 space-y-3 text-[13px] text-zinc-300">
    {(['inbound','outbound'] as const).map(direction => <div key={direction}>
      <p className="font-semibold capitalize">{direction} · default {policy[direction + '_policy' as 'inbound_policy' | 'outbound_policy'] === 'DROP' ? 'drop' : 'allow'}</p>
      <ol className="mt-1 list-inside list-decimal space-y-1">
        {policy[direction].map((rule,i) => <li key={i} className="break-words text-xs leading-5">
          {rule.label} · {rule.action === 'ACCEPT' ? 'Allow' : 'Drop'} {rule.protocol} {rule.ports || (hasPorts(rule.protocol) ? 'all ports' : '')} · {rule.networks.join(', ')}
        </li>)}
      </ol>
      {!policy[direction].length && <p className="text-xs text-zinc-400">No custom rules</p>}
    </div>)}
  </div>;
}
