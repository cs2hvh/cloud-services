import Link from 'next/link';
import { AlertTriangle, ArrowRight, ArrowUpRight, HardDrive, Plus, Server } from 'lucide-react';

import { requireAuthProfile } from '@/lib/supabase/auth';
import { createClient } from '@/lib/supabase/server';
import { VPS_PATH, formatRam, loadFleet, visibleRows, emptyFilters, type FleetRow } from './vps/_components/fleet';
import { FleetSummary, StateBadge, focus, heading, headingFont, primary } from './vps/_components/fleet-summary';

export const dynamic = 'force-dynamic';

async function getMachines(owner: string) {
  try {
    return await loadFleet(await createClient(), owner);
  } catch {
    return null;
  }
}

export default async function ComputePage() {
  const user = await requireAuthProfile();
  const rows = await getMachines(user.id);
  return (
    <div className="min-h-full bg-[#0a0a0b] px-4 py-7 text-zinc-50 sm:px-8 lg:px-10">
      <div className="@container mx-auto max-w-6xl space-y-8">
        <header className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className={heading} style={headingFont}>Compute</h1>
            <p className="mt-2 text-sm text-zinc-400">Manage virtual machines and plan dedicated infrastructure.</p>
          </div>
          <Link href={VPS_PATH + '/new'} className={primary}><Plus className="size-4" />Create VM</Link>
        </header>
        {rows === null ? (
          <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl border border-amber-300/20 bg-amber-300/5 p-4 text-sm text-amber-100">
            <AlertTriangle className="size-4" />
            <span>Fleet totals are unavailable.</span>
            <Link href={VPS_PATH} className={`rounded-sm text-sky-300 hover:underline ${focus}`}>Retry in inventory</Link>
          </div>
        ) : rows.length > 0 && <FleetSummary rows={rows} />}

        <section aria-label="Compute services" className="grid gap-4 @2xl:grid-cols-2">
          <ServiceCard title="Virtual machines" href={VPS_PATH} action="Manage machines"
            description="Deploy an OS image, choose a plan and manage networking, backups and console access." />
          <ServiceCard title="Bare metal" href="/dashboard/services/compute/bare-metal" action="Browse hardware"
            description="Compare dedicated servers by processor, memory and storage. Request a quote for your configuration." metal />
        </section>
        {rows && rows.length > 0 && <RecentMachines rows={rows} />}
        <Link href="/dashboard/services/compute/images"
          className={`group flex items-center gap-4 rounded-xl border border-white/10 bg-[#111215] p-5 hover:border-white/20 ${focus}`}>
          <HardDrive className="size-5 shrink-0 text-sky-300" />
          <span className="flex-1">
            <span className="block text-sm font-semibold">Custom images</span>
            <span className="mt-1 block text-[13px] text-zinc-400">Manage saved operating system images for compatible machines.</span>
          </span>
          <ArrowUpRight className="size-4 text-zinc-400 group-hover:text-sky-300" />
        </Link>
      </div>
    </div>
  );
}

function RecentMachines({ rows }: { rows: FleetRow[] }) {
  const recent = visibleRows(rows, new Map(), emptyFilters, 'newest').slice(0, 5);
  return (
    <section>
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 className="font-semibold">Newest machines</h2>
        <Link href={VPS_PATH} className={`inline-flex items-center gap-1 rounded-sm text-[13px] text-sky-300 hover:underline ${focus}`}>
          View all ({rows.length}) <ArrowRight className="size-3.5" />
        </Link>
      </div>
      <ul className="divide-y divide-white/[.08] rounded-xl border border-white/10 bg-[#111215]">
        {recent.map(row => (
          <li key={row.id}>
            <Link href={VPS_PATH + '/' + row.id} className={`flex items-center gap-3 rounded-lg px-4 py-3 hover:bg-white/[.03] ${focus}`}>
              <Server className="hidden size-4 shrink-0 text-zinc-500 @md:block" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{row.name}</p>
                <p className="mt-1 truncate text-xs text-zinc-400">{row.cpu_cores ?? '—'} vCPU · {formatRam(row.memory_mb)} RAM · {row.os || 'OS unavailable'}</p>
              </div>
              <span className="hidden w-40 font-mono text-xs text-zinc-400 @xl:block">{row.ip || 'Unassigned'}</span>
              <div className="w-28 text-right"><StateBadge value={row.status} /></div>
              <ArrowUpRight className="size-4 shrink-0 text-zinc-500" />
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ServiceCard({ title, href, action, description, metal }: {
  title: string; href: string; action: string; description: string; metal?: boolean;
}) {
  return (
    <Link href={href} className={`group flex flex-col rounded-xl border border-white/10 bg-[#111215] p-6 transition-colors hover:border-sky-400/40 ${focus}`}>
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 style={headingFont} className="text-xl font-semibold tracking-tight">{title}</h2>
        <svg width="74" height="56" viewBox="0 0 74 56" fill="none" strokeWidth="1.3" strokeLinejoin="round" aria-hidden
          className="shrink-0 text-sky-400/70 transition-colors group-hover:text-sky-300">
          {[2, 1, 0].map(layer => (
            <g key={layer} transform={`translate(0 ${layer * 10})`} stroke="currentColor">
              {metal && <path d="M6 15v7l31 13 31-13v-7" fill="#182633" />}
              <path d="M6 15 37 2 68 15 37 28Z" fill={layer ? '#111820' : '#162a39'} />
              {metal ? <path d="M11 21l3 1.2m3 1.3 3 1.3" /> : layer === 0 && <path d="M23 15l14-6 14 6-14 6Z" />}
            </g>
          ))}
        </svg>
      </div>
      <p className="mb-6 flex-1 text-sm leading-6 text-zinc-400">{description}</p>
      <span className="flex items-center gap-2 text-sm font-medium text-sky-300">{action}<ArrowRight className="size-4 transition-transform group-hover:translate-x-1" /></span>
    </Link>
  );
}
