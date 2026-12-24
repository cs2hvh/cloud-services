import Link from 'next/link';
import './vps/vm-controls.css';
import { AlertTriangle, ArrowRight, ArrowUpRight, Plus } from 'lucide-react';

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
    <div className="vm-workspace vm-page">
      <div className="@container min-w-0 space-y-7">
        <header className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className={heading} style={headingFont}>Compute</h1>
            <p className="mt-2 text-sm text-zinc-400">Manage virtual machines, operating system images and dedicated hardware.</p>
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

        <section aria-label="Compute services" className="grid gap-3 @[640px]:grid-cols-2 @[1160px]:grid-cols-4">
          <ServiceCard title="Virtual machines" href={VPS_PATH} action="Manage machines"
            description="Manage plans, storage, networking and backups." />
          <ServiceCard title="Networking" href="/dashboard/services/networking" action="Manage networking"
            description="Configure private networks, IPs, firewalls and load balancers." />
          <ServiceCard title="Custom images" href="/dashboard/services/compute/images" action="Manage images"
            description="Import operating system images for compatible machines." />
          <ServiceCard title="Bare metal" href="/dashboard/services/compute/bare-metal" action="Browse hardware"
            description="Compare processors, memory and disks for dedicated servers." />
        </section>
        {rows && rows.length > 0 && <RecentMachines rows={rows} />}
      </div>
    </div>
  );
}

function RecentMachines({ rows }: { rows: FleetRow[] }) {
  const recent = visibleRows(rows, new Map(), emptyFilters, 'newest').slice(0, 5);
  return (
    <section>
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 className="vm-section-title">Newest machines</h2>
        <Link href={VPS_PATH} className={`inline-flex items-center gap-1 rounded-sm text-[13px] text-sky-300 hover:underline ${focus}`}>
          View all ({rows.length}) <ArrowRight className="size-3.5" />
        </Link>
      </div>
      <ul className="divide-y divide-white/[.065] border border-white/[.075] bg-[#0f1115]">
        {recent.map(row => (
          <li key={row.id}>
            <Link href={VPS_PATH + '/' + row.id} className={`flex items-center gap-3 rounded-lg px-4 py-3 hover:bg-white/[.03] ${focus}`}>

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

function ServiceCard({ title, href, action, description }: {
  title: string; href: string; action: string; description: string;
}) {
  return (
    <Link href={href} className={`group vm-panel flex min-w-0 flex-col p-5 transition-colors hover:!border-sky-400/40 ${focus}`}>
      <h2 className="vm-section-title">{title}</h2>
      <p className="mb-5 mt-2 flex-1 text-[13px] leading-5 text-zinc-400">{description}</p>
      <span className="flex items-center gap-2 text-[13px] font-medium text-[#58b8ff]">{action}
        <ArrowRight className="size-3.5 transition-transform group-hover:translate-x-1" />
      </span>
    </Link>
  );
}
