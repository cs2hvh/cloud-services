'use client';

import { useEffect, useState } from 'react';
import { Copy, RefreshCw } from 'lucide-react';
import { VpsInterfaces } from './vps-interfaces';
import { NetworkExtras, ReverseDNS } from './vm-controls';
import type { InstanceNetwork, NetworkAddress } from '@/lib/services/compute/providers/linode/network';

import { type VMMetrics, type VMMetricsHistoryPoint } from '@/hooks/use-vm-metrics';

import { type ServerActions, type ServerData, formatBytes, getAccessInfo } from './types';

const SERIF_STYLE: React.CSSProperties = {
  fontFamily: 'var(--font-nunito), system-ui, sans-serif',
};
const MONO = 'font-[var(--font-geist-mono),ui-monospace,monospace]';
const ACCENT = '#0095FF';

interface VpsNetworkingTabProps extends ServerActions {
  server: ServerData;
  isRunning: boolean;
  isRDP: boolean;
  metrics: VMMetrics | null;
  history: VMMetricsHistoryPoint[];
}

function SectionHead({
  num,
  title,
  description,
  action,
}: {
  num: string;
  title: string;
  description?: string;
  action?: { label: string; icon?: React.ReactNode; onClick?: () => void };
}) {
  return (
    <div className="flex items-start justify-between gap-4 mb-4">
      <div className="flex items-start gap-3.5 min-w-0">
        <span className={`${MONO} pt-0.5 text-[11px] font-semibold tracking-[0.06em] text-white/35 min-w-[24px]`}>
          {num}
        </span>
        <div className="min-w-0">
          <h3 className="text-[15px] font-semibold tracking-[-0.015em] text-white mb-0.5">{title}</h3>
          {description && <p className="text-[12px] text-white/50">{description}</p>}
        </div>
      </div>
      {action && (
        <button
          type="button"
          onClick={action.onClick}
          className={`${MONO} inline-flex items-center gap-1.5 h-7 px-2.5 text-[10px] uppercase tracking-[0.12em] text-white/55 hover:text-white border border-white/[0.08] hover:border-white/[0.14] bg-transparent hover:bg-white/[0.03] rounded-[4px] transition-colors shrink-0`}
        >
          {action.icon}
          {action.label}
        </button>
      )}
    </div>
  );
}

export function VpsNetworkingTab({
  server,
  isRunning,
  isRDP,
  copyToClipboard,
  metrics,
  history,
}: VpsNetworkingTabProps) {
  const { user: defaultUser } = getAccessInfo(server.os, server.provider);
  // History is sampled throughput on both providers. Proxmox status fields
  // are cumulative counters and cannot be compared with the sampled peak.
  const latest = history.at(-1);
  const peakIn = Math.max(0, ...history.map(p => p.net_in ?? 0));
  const peakOut = Math.max(0, ...history.map(p => p.net_out ?? 0));

  const [network, setNetwork] = useState<InstanceNetwork | null>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const supportsInventory = server.provider === 'linode';
  useEffect(() => {
    if (!supportsInventory) return;
    const controller = new AbortController();
    setPending(true);
    setFailed(false);
    fetch(`/api/services/compute/vms/${server.id}/network`, {
      cache: 'no-store', signal: controller.signal,
    }).then(async (response) => {
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (!result.ok || !result.data) throw new Error();
      if (!controller.signal.aborted) setNetwork(result.data);
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    }).finally(() => {
      if (!controller.signal.aborted) setPending(false);
    });
    return () => controller.abort();
  }, [server.id, supportsInventory, revision]);

  const addresses = network?.addresses;
  const transfer = network?.transfer_used_bytes;
  const publicIPs = addresses?.filter(row => row.scope === 'public');
  const host = publicIPs
    ? publicIPs.find(row => row.address === server.ip)?.address ?? publicIPs[0]?.address
    : server.ip;
  const connectCmd = isRDP ? `mstsc /v:${host}` : `ssh ${defaultUser}@${host}`;
  return (
    <div className="space-y-7">
      <section aria-busy={pending}>
        <SectionHead
          num="01"
          title="IP addresses"
          description={network
            ? `Last checked ${new Date(network.observed_at).toLocaleString()}`
            : 'Addresses assigned to this server.'}
          action={supportsInventory && !pending ? {
            label: failed ? 'Retry' : 'Refresh',
            icon: <RefreshCw className="h-3 w-3" />,
            onClick: () => setRevision(n => n + 1),
          } : undefined}
        />
        {pending && <p role="status" className="mb-3 text-sm text-white/60">Checking network…</p>}
        {failed && <p role="alert" className="mb-3 text-sm text-amber-200">
          Network update failed. {network ? 'Showing the last successful check.' : 'Only saved addresses are shown.'}
        </p>}
        {addresses === null && <p role="status" className="mb-3 text-sm text-amber-200">
          Current addresses are unavailable. Only saved addresses are shown.
        </p>}
        {addresses ? (
          addresses.length ? addresses.map(row => (
            <AddressCard key={`${row.scope}-${row.address}-${row.prefix}`} row={row} copyToClipboard={copyToClipboard}
              id={server.id} refresh={() => setRevision(n => n + 1)} />
          )) : <p className="text-sm text-white/60">No assigned addresses were reported.</p>
        ) : (
          <div className="flex flex-wrap gap-4 rounded-md border border-white/10 bg-[#111216]">
            {server.ip && <MetaCell k="Saved IPv4" v={server.ip} mono copyValue={server.ip} onCopy={() => copyToClipboard(server.ip, 'IPv4')} />}
            {server.details?.linode?.ipv6 && <MetaCell k="Saved IPv6" v={server.details.linode.ipv6} mono />}
            {!server.ip && !server.details?.linode?.ipv6 && <MetaCell k="Saved IP" v="Unavailable" />}
          </div>
        )}
        {network && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md bg-[#111216] border border-white/10 px-5 py-4">
            <span className="text-sm text-white/65">Network transfer this month</span>
            <span className={`${MONO} text-sm text-white`}>{transfer == null ? 'Unavailable' : formatBytes(transfer)}</span>
          </div>
        )}
      </section>

      {supportsInventory && <>
        <VpsInterfaces server={server} />
        <NetworkExtras server={server} />
      </>}
      {host && <section>
        <SectionHead
          num="02"
          title={isRDP ? 'RDP connection' : 'SSH connection'}
          description="Default connection settings for this server."
        />

        <div className="border border-white/[0.06] bg-[#111216] rounded-[6px] overflow-hidden">
          {/* Header strip */}
          <div className="flex items-center justify-between px-4 py-2.5 bg-[#08090b] border-b border-white/[0.06]">
            <div className={`${MONO} flex items-center gap-2 text-[10px] uppercase tracking-[0.12em] font-semibold text-white/55`}>
              {isRDP ? 'Remote Desktop' : 'Secure Shell'}
              <span className="text-white/15 mx-1">·</span>
              <span className="text-white/75">Port {isRDP ? '3389' : '22'}</span>
              <span className="text-white/15 mx-1">·</span>
              <span className="text-white/55">TCP</span>
            </div>
            <button
              type="button"
              aria-label={isRDP ? 'Copy RDP command' : 'Copy SSH command'}
              onClick={() => copyToClipboard(connectCmd, isRDP ? 'RDP command' : 'SSH command')}
              className={`${MONO} text-[10px] uppercase tracking-[0.06em] font-medium px-2.5 py-1 rounded-[4px] transition-colors`}
              style={{ color: ACCENT }}
              onMouseEnter={(e) => { e.currentTarget.style.background = 'rgba(0,149,255,0.08)'; }}
              onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; }}
            >
              Copy
            </button>
          </div>

          {/* Command line */}
          <div className={`${MONO} px-5 py-4 flex items-center gap-2.5 text-[13px]`}>
            <span style={{ color: ACCENT }}>$</span>
            <span className="text-white">{isRDP ? 'mstsc' : 'ssh'}</span>
            <span className="text-white/55 break-all">{isRDP ? `/v:${host}` : `${defaultUser}@${host}`}</span>
          </div>

          {/* Meta row */}
          <div className={`${MONO} grid grid-cols-2 sm:grid-cols-4 gap-0 border-t border-white/[0.06]`}>
            <MetaCell k="Protocol" v={isRDP ? 'RDP' : 'SSH'} />
            <MetaCell k="Port" v={isRDP ? '3389' : '22'} divider />
            <MetaCell k="Username" v={defaultUser} mono divider copyValue={defaultUser} onCopy={() => copyToClipboard(defaultUser, 'Username')} />
            <MetaCell k="Region" v={server.displayRegion || server.region || '—'} divider />
          </div>
        </div>
      </section>}

      {/* ── 03 · Throughput (only when running) ──────────── */}
      {isRunning && metrics && latest?.net_in != null && latest.net_out != null && (
        <section>
          <SectionHead
            num="03"
            title="Network throughput"
            description="Latest sample compared with the recent peak."
          />

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-2">
            <ThroughputCard
              label="Inbound"
              value={formatBytes(latest.net_in)}
              peak={formatBytes(peakIn)}
              pct={peakIn ? latest.net_in / peakIn * 100 : 0}
            />
            <ThroughputCard
              label="Outbound"
              value={formatBytes(latest.net_out)}
              peak={formatBytes(peakOut)}
              pct={peakOut ? latest.net_out / peakOut * 100 : 0}
            />
          </div>
        </section>
      )}
    </div>
  );
}

// ─── Subcomponents ──────────────────────────────────────────────────

const SCOPE = {
  public: 'Public', private: 'Private', vpc: 'VPC', 'link-local': 'Link-local', routed: 'Routed range',
};

function AddressCard({ row, copyToClipboard, id, refresh }: ServerActions & { row: NetworkAddress; id: number; refresh: () => void }) {
  const { address, family, scope, gateway, prefix, reverse_dns } = row;
  const cidr = prefix === null ? address : `${address}/${prefix}`;
  return (
    <div className="mb-2 rounded-md border border-white/10 bg-[#111216]">
      <div className="flex items-center justify-between gap-2 px-5 py-3 border-b border-white/10">
        <div className="min-w-0">
          <div className={`${MONO} text-[10px] text-sky-400 uppercase tracking-wider`}>{SCOPE[scope]} · {family}</div>
          <div className={`${MONO} mt-1 break-all text-[13px] text-white`}>{cidr}</div>
        </div>
        <button
          type="button"
          aria-label={`Copy ${SCOPE[scope]} ${family} ${address}`}
          className="inline-flex items-center gap-2 rounded border border-white/15 px-3 py-2 text-xs text-white/75 hover:text-white"
          onClick={() => copyToClipboard(scope === 'routed' ? cidr : address, family)}
        >
          <Copy className="size-3"/> Copy
        </button>
      </div>
      <div className="grid sm:grid-cols-2">
        <MetaCell k="Gateway" v={gateway ?? '—'} mono />
        <MetaCell k="Custom reverse DNS" v={reverse_dns ?? '—'} mono divider />
      </div>
      {scope === 'public' && <ReverseDNS id={id} address={address} value={reverse_dns} refresh={refresh} />}
    </div>
  );
}

function MetaCell({
  k,
  v,
  mono,
  divider,
  copyValue,
  onCopy,
}: {
  k: string;
  v: string;
  mono?: boolean;
  divider?: boolean;
  copyValue?: string;
  onCopy?: () => void;
}) {
  return (
    <div className={`px-5 py-3 min-w-0 break-all flex flex-col gap-1 ${divider ? 'sm:border-l sm:border-white/[0.06]' : ''}`}>
      <span className={`${MONO} text-[9.5px] uppercase tracking-[0.14em] font-semibold text-white/40`}>
        {k}
      </span>
      <span className={`text-[12.5px] text-white flex items-center gap-1.5 ${mono ? MONO : ''}`}>
        {v}
        {copyValue && onCopy && (
          <button
            type="button"
            onClick={onCopy}
            className="text-white/25 hover:text-[#0095FF] transition-colors"
            title={`Copy ${k}`}
          >
            <Copy className="h-2.5 w-2.5" />
          </button>
        )}
      </span>
    </div>
  );
}

function ThroughputCard({
  label,
  value,
  peak,
  pct,
}: {
  label: string;
  value: string;
  peak: string;
  pct: number;
}) {
  return (
    <div className="border border-white/[0.06] bg-[#111216] rounded-[5px] px-5 py-4 flex flex-col gap-3">
      <div className="flex items-center justify-between">
        <span className={`${MONO} text-[10px] uppercase tracking-[0.14em] text-white/45`}>
          {label}
        </span>

      </div>
      <div className="flex items-end justify-between gap-3">
        <span
          style={SERIF_STYLE}
          className="text-[28px] leading-none font-bold tabular-nums tracking-[-0.03em] text-white"
        >
          {value}/s
        </span>
        <span className={`${MONO} text-[10.5px] text-white/40`}>peak {peak}/s</span>
      </div>
      <div className="h-[3px] overflow-hidden bg-white/[0.06] rounded-[2px]">
        <div
          className="h-full transition-all duration-500 rounded-[2px]"
          style={{
            width: `${pct}%`,
            background: ACCENT,
            boxShadow: `0 0 8px rgba(0,149,255,0.4)`,
          }}
        />
      </div>
    </div>
  );
}
