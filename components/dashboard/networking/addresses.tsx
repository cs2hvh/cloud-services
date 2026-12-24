"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Copy, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { copyToClipboard } from "@/lib/utils/safe-clipboard";
import type { AddressDetail, AddressInventory } from "@/lib/services/networking/addresses/inventory";
import type { AddressCommand, AddressKind } from "@/lib/services/networking/addresses/schema";

const base = "/api/services/networking/addresses";
const field = "w-full min-w-0 rounded-md border border-white/15 bg-[#0e1014] px-3 py-2.5 text-sm text-white";
const minor = "rounded-md border border-white/15 px-3 py-2 text-xs font-medium hover:border-white/25 hover:bg-white/5 disabled:opacity-50";
const names: Record<AddressKind, string> = {
  public_ipv4: "Additional public IPv4", private_ipv4: "Private IPv4", reserved_ipv4: "Reserved IPv4",
  ipv6_range: "Routed IPv6", ipv4_share: "Shared IPv4",
};
type Machine = AddressInventory["machines"][number];
type Entry = AddressDetail["resources"][number];
type Intent = {
  title: string; description: string; action: AddressCommand["action"];
  kind?: AddressKind; record?: Entry; address?: string; dns?: string; ipv6?: boolean;
};
function requestBody(intent: Intent, vm: AddressDetail, peer: Machine | undefined, enteredName: string, peerName: string, dns: string) {
  return {
    action: intent.action, name: enteredName, acknowledged: true,
    ...(intent.kind && { kind: intent.kind }),
    ...(intent.record && { key: intent.record.key, revision: intent.record.revision }),
    ...(intent.action === "route_ipv6" && { prefix: vm.prefix }),
    ...(intent.action === "reverse_dns" && { address: intent.address, hostname: dns.trim() || null }),
    ...(peer && { peer: peer.id, peerName }),
  };
}

function AddressDialog({ vm, intent, machines, close, refresh }: {
  vm: AddressDetail; intent: Intent; machines: Machine[]; close: () => void; refresh: (id: number) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [value, setValue] = useState("");
  const [peerId, setPeerId] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [hostname, setHostname] = useState(intent.dns ?? "");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  const moving = intent.action === "move";
  const pairing = moving || intent.action === "share";
  const needed = moving ? intent.kind! : "ipv4_share";
  const eligible = machines.filter(m => m.id !== vm.id && m.region === vm.region && m.status === "stopped" &&
    m.included.includes(needed) && !m.resources.some(row => row.kind === needed || row.state !== "active"));
  const peer = pairing ? eligible.find(m => m.id === Number(peerId)) : undefined;
  const valid = confirmation === vm.name && (!intent.ipv6 || !!hostname.trim()) &&
    (!pairing || (peer && peer.name === value));
  const submitting = useRef(false);
  async function submit() {
    if (!valid || submitting.current || failure) return;
    submitting.current = true;
    setBusy(true);
    try {
      const response = await fetch(base + "/" + vm.id, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody(intent, vm, peer, confirmation, value, hostname)),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || !body?.data?.confirmed) {
        setFailure(body?.message || "The result is unknown. Refresh before making another change.");
        return;
      }
      toast.success(intent.title + " · Confirmed");
      refresh(peer?.id ?? vm.id);
    } catch {
      setFailure("Unable to confirm this change. Refresh the inventory and check its status.");
    } finally { setBusy(false); submitting.current = false; }
  }
  return (
    <dialog ref={dialog} aria-labelledby="address-title" onCancel={event => { event.preventDefault(); if (!busy) close(); }}
      className="m-auto max-h-[90dvh] w-[min(460px,calc(100%-2rem))] overflow-auto rounded-[5px] border border-white/15 bg-[#111216] p-5 text-zinc-100 backdrop:bg-black/75">
      <div className="vm-caption">{vm.region} · {vm.name}</div>
      <h2 id="address-title" className="vm-section-title mt-2">{intent.title}</h2>
      <p className="mt-2 text-sm leading-5 text-zinc-400">{intent.description}</p>
      {(intent.address || intent.record?.address) && <code className="mt-3 block break-all border border-white/10 bg-black/30 p-3 text-xs">
        {intent.address ?? intent.record?.address}
      </code>}
      <form className="mt-4 space-y-4" onSubmit={event => { event.preventDefault(); void submit(); }}>
        {intent.action === "reverse_dns" && (
          <label className="block text-sm">Hostname
            <input className={field + " mt-1.5"} value={hostname} placeholder="host.example.com" required={intent.ipv6}
              onChange={event => setHostname(event.target.value)} maxLength={253} autoComplete="off" disabled={busy}/>
          </label>
        )}
        {pairing && (
          <label className="block text-sm">Destination server
            <select className={field + " mt-1.5"} disabled={busy} value={peerId} onChange={event => { setPeerId(event.target.value); setValue(""); }}>
              <option value="">Select a stopped server</option>
              {eligible.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
            {!eligible.length && <span className="mt-2 block text-xs text-amber-200">No eligible stopped servers with a free allowance in {vm.region}.</span>}
          </label>
        )}
        <label className="block text-sm">Type <strong>{vm.name}</strong> to confirm
          <input autoComplete="off" className={field + " mt-1.5"} value={confirmation} onChange={event => setConfirmation(event.target.value)} disabled={busy}/>
        </label>
        {peer && <label className="block text-sm">Type <strong>{peer.name}</strong> to confirm the destination
          <input autoComplete="off" className={field + " mt-1.5"} value={value} onChange={event => setValue(event.target.value)} disabled={busy}/>
        </label>}
        {failure && <p role="alert" className="text-sm text-amber-200">{failure}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className="vm-command" disabled={busy} onClick={close}>Cancel</button>
          {failure ? <button type="button" className="vm-command" onClick={() => refresh(vm.id)}>Refresh inventory</button>
            : <button type="submit" className="vm-command vm-command-primary" disabled={busy || !valid}>
              {busy ? "Verifying…" : "Confirm change"}
            </button>}
        </div>
      </form>
    </dialog>
  );
}

function products(vm: AddressDetail): Intent[] {
  const free = (kind: AddressKind) => vm.included.includes(kind) && !vm.resources.some(r => r.kind === kind);
  const actions: Intent[] = [];
  if (vm.legacy && free("public_ipv4")) actions.push({ title: "Add public IPv4", action: "allocate", kind: "public_ipv4",
    description: "Request an additional public IP. Technical justification and upstream approval may be required." });
  if (vm.legacy && free("private_ipv4") && !vm.addresses?.some(row => row.scope === "private")) actions.push({
    title: "Add private IPv4", action: "allocate", kind: "private_ipv4",
    description: "Allocate one regional private address. Use a VPC when you need network isolation." });
  if (free("reserved_ipv4") && vm.legacy) actions.push({ title: "Reserve IPv4", action: "reserve",
    description: "Create an unassigned public IPv4 address in this region. It uses a funded slot until released, even while unassigned." });
  if (vm.prefix && free("ipv6_range") && !vm.addresses?.some(row => row.scope === "routed")) actions.push({
    title: "Route IPv6 /" + vm.prefix, action: "route_ipv6",
    description: "Route a new range to this server. Configure the individual addresses inside the guest before use." });
  return actions;
}

function recordActions(record: Entry, vm: AddressDetail): Intent[] {
  if (!record.address || record.state !== "active") return [];
  const kind = record.kind;
  const actions: Intent[] = [];
  if (kind === "public_ipv4" || kind === "private_ipv4") actions.push({
    title: "Release", action: "release", record, kind,
    description: "Permanently release this additional address. Connections and DNS records that rely on it may stop working.",
  });
  if (kind === "reserved_ipv4") {
    if (!record.attached) actions.push({ title: "Assign", action: "assign", record,
      description: "Assign the reservation to this server as a secondary IPv4 address." });
    actions.push({ title: "Unreserve", action: "unreserve", record,
      description: record.attached
        ? "This ends the reservation. The address stays attached as an additional public IP and requires an available public IPv4 allowance."
        : "Permanently release the unassigned address. You may not be able to recover it." });
  }
  if (kind === "ipv6_range") actions.push({ title: "Remove range", action: "remove_ipv6", record,
    description: "Permanently remove the routed IPv6 range. All addresses in the range will stop working." });
  if (kind === "ipv4_share") actions.push({ title: "Stop sharing", action: "unshare", record,
    description: "Remove the shared address from this server. Update any guest failover settings separately." });
  if (kind === "public_ipv4") actions.push({ title: "Share", action: "share", record,
    description: "Make this address available to another server for failover. An approved failover service must be configured inside both servers." });
  if (record.attached && (kind === "public_ipv4" || kind === "ipv6_range" || kind === "reserved_ipv4")) {
    actions.push({ title: "Move", action: "move", kind, record,
      description: "Move this address from " + vm.name + " to another stopped VM in the same region. Review guest configuration before restarting." });
  }
  return actions;
}

function CopyAddress({ value }: { value: string }) {
  return <button className="inline-flex max-w-full items-center gap-2 text-left font-mono text-xs text-white hover:text-sky-300"
    type="button" aria-label={"Copy " + value} onClick={async () => {
      if (await copyToClipboard(value)) toast.success("Address copied");
      else toast.error("Unable to copy the address");
    }}><span className="break-all">{value}</span><Copy className="size-3.5 shrink-0 text-zinc-500"/></button>;
}

function Details({ vm, open }: { vm: AddressDetail; open: (intent: Intent) => void }) {
  const actions = products(vm);
  const canChange = !vm.pending && vm.stopped && !!vm.addresses;
  return <div className="min-w-0 space-y-6">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0">
        <h2 className="vm-section-title break-all">{vm.name}</h2>
        <p className="mt-1 text-xs text-zinc-400">{vm.region} · {vm.status} · Checked {new Date(vm.observed_at).toLocaleString()}</p>
      </div>
      <Link className="vm-command" href={"/dashboard/services/compute/vps/" + vm.id + "#networking"}>VM networking →</Link>
    </div>
    <section>
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-base font-semibold">Assigned addresses</h3>
        <span className="text-xs text-white/55">Monthly transfer · {vm.transfer_used_bytes == null ? "Unavailable" :
          (vm.transfer_used_bytes / 1e9).toLocaleString(undefined, { maximumFractionDigits: 3 }) + " GB"}</span>
      </div>
      {vm.addresses == null ? <p role="alert" className="vm-panel p-4 text-sm text-amber-200">Address inventory unavailable. Refresh to recheck the server.</p>
        : !vm.addresses.length ? <p className="vm-panel p-4 text-sm text-zinc-400">No assigned addresses reported.</p> :
        <ul className="vm-panel divide-y divide-white/[.07]">
          {vm.addresses.map(row => <li key={row.scope + row.address} className="flex flex-wrap items-center justify-between gap-4 px-4 py-4">
            <div className="min-w-0">
              <p className="vm-caption mb-1">{row.family} · {row.scope}{row.address === vm.primary ? " · Primary" : ""}</p>
              <CopyAddress value={row.address}/>
              {row.prefix != null && <span className="ml-1 font-mono text-xs text-white/55">/{row.prefix}</span>}
              {row.gateway && <p className="mt-1 break-all text-xs text-white/50">Gateway · {row.gateway}</p>}
            </div>
            {row.scope === "public" && <div className="flex min-w-0 flex-wrap items-center gap-3 text-xs">
              {row.reverse_dns && <span className="break-all text-zinc-300">{row.reverse_dns}</span>}
              <button type="button" disabled={vm.pending || !["running","stopped"].includes(vm.status)} className={minor} onClick={() => open({
                title: "Reverse DNS", action: "reverse_dns", address: row.address, dns: row.reverse_dns ?? "", ipv6: row.family === "IPv6",
                description: "Set up forward DNS first." + (row.family === "IPv4" ? " Leave the hostname blank to reset the record." : ""),
              })}>Edit reverse DNS</button>
            </div>}
          </li>)}
        </ul>}
    </section>
    <section>
      <h3 className="mb-2 text-base font-semibold">Address management</h3>
      <p className="mb-4 text-[13px] text-zinc-400">{vm.pending
        ? "A pending operation needs verification. Further changes are locked."
        : !vm.stopped ? "Stop this VM to add, move or release addresses. Hourly billing continues while stopped."
        : "Only approved, funded allocations are available. Remove dependent services before releasing an address."}</p>
      {actions.length > 0 && <div className="mb-4 flex flex-wrap gap-2">{actions.map(intent =>
        <button key={intent.title} className="vm-command" type="button" disabled={!canChange} onClick={() => open(intent)}>{intent.title}</button>)}</div>}
      {!vm.resources.length ? <p className="vm-panel px-4 py-5 text-sm text-zinc-400">
        {actions.length ? "No additional managed addresses yet." : "No additional address allowances are available for this configuration."}
      </p> : <ul className="vm-panel divide-y divide-white/[.07]">
        {vm.resources.map(item => <li className="flex flex-wrap items-center justify-between gap-3 px-4 py-4" key={item.key}>
          <div className="min-w-0">
            <p className="mb-1 text-[13px] font-medium">{names[item.kind]} · {item.kind === "reserved_ipv4" && !item.attached ? "Unassigned" : item.state}</p>
            {item.address && <CopyAddress value={item.address}/>}
          </div>
          <div className="flex flex-wrap gap-2">{recordActions(item, vm).map(intent =>
            <button key={intent.action} className={minor} type="button" disabled={!canChange} onClick={() => open(intent)}>{intent.title}</button>)}</div>
        </li>)}
      </ul>}
      <p className="mt-3 text-xs text-zinc-400">Need another allocation or help with a pending change? <Link className="text-sky-300 hover:underline" href="/dashboard/support">Contact support</Link></p>
    </section>
  </div>;
}

export function Addresses() {
  const requested = useSearchParams().get("vm");
  return <AddressInventoryView key={requested ?? "default"} requested={requested}/>;
}

function AddressInventoryView({ requested }: { requested: string | null }) {
  const [selected, setSelected] = useState(() => requested == null ? 0 : /^[1-9]\d*$/.test(requested) ? Number(requested) : -1);
  const [revision, setRevision] = useState(0);
  const [query, setQuery] = useState("");
  const [inventory, setInventory] = useState<AddressInventory>();
  const [vm, setVm] = useState<AddressDetail>();
  const [error, setError] = useState("");
  const [intent, setIntent] = useState<Intent>();
  const refresh = useCallback((id: number) => {
    setIntent(undefined);
    setSelected(id);
    setQuery("");
    setVm(undefined);
    setInventory(undefined);
    setError("");
    setRevision(n => n + 1);
  }, []);
  useEffect(() => {
    const abort = new AbortController();
    setError(""); setVm(undefined); setInventory(undefined);
    fetch(base, { cache: "no-store", signal: abort.signal })
      .then(async response => {
        const result = await response.json();
        if (!response.ok || !Array.isArray(result.data?.machines)) throw new Error();
        if (!abort.signal.aborted) {
          const machines = result.data.machines as Machine[];
          setInventory(result.data);
          setSelected(current => current || machines[0]?.id || 0);
        }
      }).catch(() => { if (!abort.signal.aborted) setError("Could not load the address inventory."); });
    return () => abort.abort();
  }, [revision]);

  useEffect(() => {
    if (!selected || !inventory) return;
    const abort = new AbortController();
    setError(""); setVm(undefined); setIntent(undefined);
    if (!inventory.machines.some(m => m.id === selected)) {
      setError("This VM is no longer available. Select a different server.");
      return;
    }
    fetch(base + "/" + selected, { cache: "no-store", signal: abort.signal })
      .then(async response => {
        const result = await response.json();
        if (!response.ok || result.data?.id !== selected) throw new Error();
        if (!abort.signal.aborted) setVm(result.data);
      }).catch(() => { if (!abort.signal.aborted) setError("Could not verify this VM’s addresses. Refresh or select another server."); });
    return () => abort.abort();
  }, [selected, inventory]);
  const rows = inventory?.machines ?? [];
  const visible = rows.filter(m => [m.name,m.region,m.primary,...m.resources.map(r => r.address)]
    .some(v => v?.toLowerCase().includes(query.trim().toLowerCase())));
  const resources = rows.flatMap(m => m.resources);
  const totals = [
    ["Virtual machines", rows.length],
    ["Reserved IPv4", resources.filter(r => r.kind === "reserved_ipv4" && r.state === "active").length],
    ["Routed IPv6", resources.filter(r => r.kind === "ipv6_range" && r.state === "active").length],
    ["Pending or review", resources.filter(r => r.state !== "active").length],
  ] as const;
  return <main className="vm-page @container">
    <header className="mb-6 flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-3xl font-semibold tracking-tight sm:text-[34px]">IP <span className="font-normal text-[#0095ff]">addresses</span></h1>
      <button type="button" className="vm-command" onClick={() => refresh(selected)}>
        <RefreshCw className="size-3.5"/>Refresh
      </button>
    </header>
    <dl className="vm-metrics mb-7">{totals.map(([name,count]) =>
      <div key={name}><dt>{name}</dt><dd className="vm-figure">{inventory ? count : "—"}</dd></div>)}</dl>
    {error && <p role="alert" className="mb-4 border border-amber-500/25 p-4 text-sm text-amber-200">{error}</p>}
    {!inventory && !error && <p role="status">Loading inventory…</p>}
    {inventory && (!rows.length ?
      <div className="vm-panel p-8 text-center"><h2 className="vm-section-title">No compatible servers</h2>
        <Link className="vm-command vm-command-primary mt-4" href="/dashboard/services/compute/vps/new">Launch server</Link>
      </div> :
      <div className="grid min-w-0 gap-6 @[850px]:grid-cols-[minmax(270px,28%)_minmax(0,1fr)]">
        <div className="min-w-0">
          <input type="search" aria-label="Find a server or address" placeholder="Filter by server, IP or region" className={field}
            value={query} onChange={event => setQuery(event.target.value)}/>
          <div className="vm-panel mt-3 max-h-56 divide-y divide-white/[.07] overflow-auto @[850px]:max-h-[65dvh]">
            {visible.map(row =>
              <button type="button" key={row.id} className={`block w-full px-4 py-3 text-left transition-colors ${row.id === selected ? "bg-[#0095ff]/10 shadow-[inset_2px_0_0_#0095ff]" : "hover:bg-white/[.04]"}`}
                onClick={() => setSelected(row.id)} aria-pressed={row.id === selected}>
                <span className="block truncate text-sm font-semibold">{row.name}</span>
                <span className="mt-1 block truncate font-mono text-xs text-zinc-400">{row.primary ?? "Unassigned"} · {row.region}</span>
              </button>)}
            {!visible.length && <p className="p-4 text-sm text-zinc-400">No matches.</p>}
          </div>
        </div>
        {!visible.some(row => row.id === selected) ? (
          <p className="vm-panel self-start p-5 text-sm text-zinc-400">Select a matching server to see its addresses.</p>
        ) : vm?.id === selected ? <Details vm={vm} open={setIntent}/> : !error && <p role="status" className="text-sm text-white/60">Checking current assignments…</p>}
      </div>)}
    {intent && vm?.id === selected && <AddressDialog vm={vm} machines={rows} intent={intent} refresh={refresh} close={() => setIntent(undefined)}/>}
  </main>;
}
