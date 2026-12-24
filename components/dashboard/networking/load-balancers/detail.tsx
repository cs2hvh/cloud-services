"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { Detail, Listener, Metrics, Sample } from "@/lib/services/networking/load-balancers/schema";
import { ChangeDialog, type Selection } from "./change-dialog";
import { api, Badge, danger, font, heading, input, muted, panel, path, primary, ReadState, Reload, secondary, textAction, useResource } from "./common";

function trend(points: Sample[]) {
  if (points.length < 2) return "";
  const first = points[0][0];
  const span = points[points.length - 1][0] - first;
  const peak = Math.max(1,...points.map(point => point[1]));
  return span > 0 ? points.map(([time,value]) => `${((time-first)*400/span).toFixed(1)},${(64-value*60/peak).toFixed(1)}`).join(" ") : "";
}

function Traffic({ id }: {id:string}) {
  const {data, error, reload} = useResource<Metrics>(api + "/" + id + "?view=metrics");
  return <section className={panel + " p-4 sm:p-5"}>
    <div className="mb-4 flex items-center justify-between">
      <h2 className="text-base font-semibold">Recent traffic</h2><button className={textAction} onClick={reload}>Refresh metrics</button>
    </div>
    {error ? <p role="alert" className={muted}>Traffic readings are temporarily unavailable.</p> : !data ?
      <p role="status" className={muted}>Loading metrics…</p> :
      <div className="grid gap-5 sm:grid-cols-3">
        {(["connections","inbound","outbound"] as const).map(name => {
          const points = data[name];
          const last = points.at(-1);
          const line = trend(points);
          return <div key={name} className="min-w-0">
            <p className="text-[13px] capitalize text-zinc-300">{name}{name === "connections" ? "" : " traffic · relative"}</p>
            {last ? <>
              <p className="mt-1 text-sm tabular-nums text-zinc-100">
                {name === "connections" ? last[1].toLocaleString() + " connections" : points.length + " samples"}
              </p>
              {line ? <svg className="my-2 h-16 w-full" viewBox="0 0 400 68" preserveAspectRatio="none" role="img" aria-label={name + " trend"}>
                <path d="M0 4H400 M0 34H400 M0 64H400" stroke="#ffffff15" />
                <polyline points={line} fill="none" stroke="#38bdf8" strokeWidth="2" vectorEffect="non-scaling-stroke" />
              </svg> : <p className={muted}>Waiting for more samples.</p>}
              <p className="text-xs text-zinc-400">{new Date(points[0][0]).toLocaleString()} – {new Date(last[0]).toLocaleString()}</p>
            </> : <p className={muted + " mt-3"}>No samples available</p>}
          </div>;
        })}
      </div>}
  </section>;
}

function Pool({ listener, detail, change }: { listener: Listener; detail: Detail; change: (value: Selection) => void }) {
  const eligible = detail.candidates.some(vm => !listener.backends.some(node => node.server_id === vm.id));
  const algorithms = {roundrobin:"Round robin",leastconn:"Least connections",source:"Source IP"};
  const sticky = {none:"off",table:"source table",http_cookie:"HTTP cookie"};
  return <section className={panel}>
    <header className="flex flex-wrap items-start justify-between gap-3 px-4 py-4 sm:px-5">
      <div className="min-w-0 space-y-1">
        <h3 className="text-base font-semibold">{listener.protocol.toUpperCase()} <span className="font-mono text-sky-300">:{listener.port}</span></h3>
        <p className={muted}>{algorithms[listener.algorithm]} · Stickiness {sticky[listener.stickiness]} · Passive checks {listener.check_passive ? "on" : "off"}</p>
        <p className={muted + " break-all"}>{listener.check === "none" ? "Active health checks off" :
          `${listener.check === "connection" ? "TCP connection" : listener.check === "http_body" ? "HTTP body" : "HTTP"} ${listener.check_path ?? ""} · every ${listener.check_interval}s · timeout ${listener.check_timeout}s · ${listener.check_attempts} attempts`}</p>
        {listener.protocol === "https" && <div className={muted + " break-all"}>
          <p>Certificate · {listener.certificate_name ?? "Name unavailable"}</p>
          <p className="font-mono text-xs">{listener.fingerprint ?? "Fingerprint unavailable"}</p>
          <p>TLS terminates here. Backend connections use private HTTP.</p>
        </div>}
      </div>
      <div className="flex flex-wrap items-center gap-4">
        <button className={textAction} onClick={() => change({action:"listener.update",listener})}>Edit listener</button>
        {!listener.backends.length && <button className="text-[13px] text-red-300" onClick={() => change({action:"listener.delete",listener})}>Delete listener</button>}
      </div>
    </header>
    <div className="flex flex-wrap items-center justify-between gap-2 border-y border-white/10 bg-black/20 px-4 py-3 sm:px-5">
      <p className="text-[13px] font-medium">{listener.backends.length} backends · {listener.backends.filter(b => b.status === "UP").length} up</p>
      <button className={textAction} disabled={!eligible} onClick={() => change({action:"backend.add",listener})}>Add backend</button>
    </div>
    {!eligible && <p className={muted + " px-4 py-3 sm:px-5"}>No additional eligible VMs. Use a VM in this region with a managed private IPv4 address and no other pool assignment.</p>}
    {eligible && !listener.backends.length && <p className={muted + " px-4 py-4 sm:px-5"}>Add a backend to start routing traffic.</p>}
    <div className="divide-y divide-white/[.07]">
      {listener.backends.map(backend => (
        <div key={backend.id} className="grid grid-cols-2 items-center gap-3 px-4 py-3 text-[13px] sm:px-5 md:grid-cols-[minmax(0,1.6fr)_1fr_1fr_1fr_auto]">
          <Link href={`/dashboard/services/compute/vps/${backend.server_id}`} className="min-w-0 break-all text-sky-300 hover:underline">
            {backend.name} <span className="font-mono text-zinc-400">:{backend.port}</span>
          </Link>
          <Badge state={backend.status}/><span className="capitalize">{backend.mode}</span>
          <span className="text-zinc-400">Weight {backend.weight}</span>
          <div className="col-span-2 flex items-center gap-4 md:col-span-1">
            <button className={textAction} onClick={() => change({action:"backend.update",listener,backend})}>Edit</button>
            <button className="text-red-300" onClick={() => change({action:"backend.remove",listener,backend})}>Remove</button>
          </div>
        </div>
      ))}
    </div>
  </section>;
}

function mb(amount: number | null) {
  return amount == null ? "Unavailable" : amount.toLocaleString("en-US", {maximumFractionDigits:2}) + " MB";
}

export function BalancerDetail({id}: {id:string}) {
  const { data, reload, error } = useResource<Detail>(api + "/" + id);
  const router = useRouter();
  const [selection, setSelection] = useState<Selection | null>(null);
  const [filter, setFilter] = useState("");
  const balancer = data?.balancer;
  const front = data?.frontend;
  const listeners = data?.listeners.filter(item => !filter || item.protocol === filter) ?? [];
  return <div className="vm-page @container space-y-6">
    <Link href={path} className={textAction}>← Load balancers</Link>
    {!data || !balancer ? <ReadState error={error} reload={reload}/> : <>
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 style={font} className={heading + " break-all"}>{balancer.label}</h1>
          <div className="mt-2 flex items-center gap-3"><Badge state={balancer.state}/><span className={muted}>{balancer.region}</span></div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Reload click={reload}/>
          {front && <button className={secondary} onClick={() => setSelection({action:"update"})}>Edit settings</button>}
        </div>
      </header>
      {!front ? <div className={panel + " p-5 text-sm text-amber-100"} role="status">
        {balancer.state === "review" ? "The previous request could not be confirmed. Contact support before trying again."
          : "A request is pending. Refresh for its current state. If this persists, contact support."} The slot remains reserved.
      </div> : <>
        <dl className="vm-metrics">
          <div><dt>IPv4</dt><dd className="mt-2 break-all font-mono text-sm">{front.ipv4 ?? "Unavailable"}</dd></div>
          <div><dt>IPv6</dt><dd className="mt-2 break-all font-mono text-sm">{front.ipv6 ?? "Unavailable"}</dd></div>
          <div><dt>Inbound this month</dt><dd className="mt-2 text-base tabular-nums">{mb(front.transfer_in_mb)}</dd></div>
          <div><dt>Outbound this month</dt><dd className="mt-2 text-base tabular-nums">{mb(front.transfer_out_mb)}</dd></div>
        </dl>
        <div className="flex flex-wrap justify-between gap-2 text-[13px] text-zinc-400">
          <p className="break-all">Hostname · <span className="font-mono text-zinc-200">{front.hostname ?? "Unavailable"}</span></p>
          <p>Connection throttle · {balancer.client_conn_throttle ? balancer.client_conn_throttle + "/s" : "Off"}</p>
        </div>
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            <h2 style={font} className="mr-auto text-xl font-semibold">Listeners</h2>
            <select className={input + " !w-auto"} aria-label="Filter listeners" value={filter} onChange={e => setFilter(e.target.value)}>
              <option value="">All protocols</option><option value="tcp">TCP</option><option value="http">HTTP</option><option value="https">HTTPS</option>
            </select>
            <button className={primary} onClick={() => setSelection({action:"listener.create"})}>Add listener</button>
          </div>
          {listeners.map(listener => <Pool key={listener.id} listener={listener} detail={data} change={setSelection}/>)}
          {!listeners.length && <p className={panel + " p-6 text-sm text-zinc-400"}>{filter ? "No listeners match this protocol." : "Add a TCP, HTTP or HTTPS listener to accept traffic."}</p>}
        </div>
        <Traffic id={id}/>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/10 pt-5">
          <p className={muted}>{data.listeners.length ? "Remove all backends and listeners before deletion." : "Deleting this balancer permanently removes its endpoint."}</p>
          <button className={danger} disabled={!!data.listeners.length} onClick={() => setSelection({action:"delete"})}>Delete load balancer</button>
        </div>
      </>}
      {selection && <ChangeDialog selection={selection} detail={data} close={() => setSelection(null)}
        done={() => { setSelection(null); if (selection.action === "delete") router.push(path); else { setFilter(""); reload(); } }}/>}
    </>}
  </div>;
}
