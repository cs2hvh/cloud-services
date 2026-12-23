"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Copy, ExternalLink, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import api from "@/lib/axios/axios";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { StatusBadge } from "./status-badge";
import type { ServerRow } from "./types";

export function Owner({ server }: { server: ServerRow }) {
  const label = server.owner_email || server.owner_id || "Unassigned";
  return server.owner_id ? (
    <Link href={"/users/" + server.owner_id} className="text-primary hover:underline" title={label}>{label}</Link>
  ) : <span>{label}</span>;
}

export function price(value: number | null, digits = 5) {
  if (value == null || !Number.isFinite(Number(value))) return "—";
  return Number(value).toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: digits });
}

export function Indicators({ server }: { server: ServerRow }) {
  const meterIssue = ["missing", "check meter", "owner mismatch"].includes(server.meter);
  return (
    <div className="space-y-1 text-xs">
      <p className={meterIssue ? "font-semibold text-rose-500" : "text-muted-foreground"}>
        Meter · {server.meter}
      </p>
      {server.lease && <p className="text-amber-500">
        {server.lease === "unknown" ? "Lock unavailable" : "Locked · " + server.lease.kind}
      </p>}
      {server.stage === "failed" && <p className="text-rose-500">Last operation failed</p>}
      {server.billing_end && <p className="text-amber-500">Check retained record</p>}
    </div>
  );
}

const verbs = { start: "Start", stop: "Shut down", reboot: "Reboot", delete: "Delete" };
type Action = keyof typeof verbs;
const formatTime = (time: string | null) => time ? new Date(time).toLocaleString() : "—";

export function ServerDetail({ id, owner, close, changed }: { id: number; owner: string; close: () => void; changed: () => void }) {
  const [row, setRow] = useState<ServerRow | null>(null);
  const [error, setError] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [action, setAction] = useState<Action | null>(null);
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");

  useEffect(() => {
    let current = true;
    setError(false);
    setRow(null);
    setAction(null);
    setConfirmation("");
    api.get<{ data: ServerRow }>("/admin/servers/" + id).then(res => {
      if (!current) return;
      if (res.data?.data?.id !== id || (owner && res.data.data.owner_id !== owner)) setError(true);
      else setRow(res.data.data);
    }).catch(() => { if (current) setError(true); });
    return () => { current = false; };
  }, [id, owner, refresh]);

  async function submit() {
    if (!action || busy || !row || row.lease || (action === "delete" && confirmation !== row.name)) return;
    const headers = { "x-vm-target": encodeURIComponent(JSON.stringify([id, row.name, row.owner_id, row.status])) };
    setBusy(true);
    try {
      if (action === "delete") {
        const res = await api.delete("/admin/servers/" + id, { headers });
        if (!res.data?.result?.success) {
          setNotice("Deletion not confirmed. Verify server and billing state before retrying.");
        } else {
          if (res.data.result.cleanupPending) toast.warning(res.data.result.message || "Billing cleanup is pending.");
          else toast.success(row.name + " deleted");
          close();
        }
      } else {
        const res = await api.post("/admin/servers/" + id + "/power", { action }, { headers });
        if (!res.data?.ok) setNotice("Could not confirm the request. Verify the machine state before retrying.");
        else if (res.status === 202 || res.data.pending) setNotice("Request submitted. Refresh to check the observed power state.");
        else setNotice("Power state confirmed.");
      }
    } catch {
      setNotice("Outcome unknown. Verify the server before submitting another command.");
    } finally {
      setAction(null);
      setConfirmation("");
      setBusy(false);
      setRefresh(n => n + 1);
      changed();
    }
  }

  const locked = !!row?.lease && row.lease !== "unknown";
  const cleanup = row?.provider === "linode" && !!row.billing_end && ["destroyed", "error"].includes(row.status);
  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
      <DialogContent className="max-h-[88vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="break-all pr-6">{row?.name || "Server details"}</DialogTitle>
          <DialogDescription>Server #{id} · Times shown in your local timezone</DialogDescription>
        </DialogHeader>
        {notice && <p role="status" className="rounded-lg border bg-muted/30 p-3 text-sm">{notice}</p>}
        {error ? (
          <div role="alert" className="flex items-center justify-between gap-3 text-sm">Server details unavailable.
            <Button size="sm" variant="outline" onClick={() => setRefresh(n => n + 1)}>Retry</Button>
          </div>
        ) : !row ? <p role="status">Loading server…</p> : (
          <>
            <div className="flex flex-wrap items-center gap-3">
              <StatusBadge status={row.status} />
              <Indicators server={row}/>
              <Button disabled={busy} variant="outline" size="sm" className="ml-auto" onClick={() => setRefresh(n => n + 1)}>
                <RefreshCw className="size-4" /> Refresh
              </Button>
            </div>
            <dl className="grid grid-cols-1 gap-3 rounded-xl border bg-muted/20 p-4 text-sm sm:grid-cols-2">
              <div className="sm:col-span-2"><dt className="text-xs text-muted-foreground">Owner</dt><dd className="break-all"><Owner server={row}/></dd></div>
              {[
                ["Provider", row.provider === "linode" ? "Linode" : "Proxmox"],
                ["Region / host", row.location || row.node],
                ["Plan", row.plan_slug],
                ["Operating system", row.os],
                ["Compute", `${row.cpu_cores ?? "—"} vCPU · ${row.memory_mb ?? "—"} MB RAM · ${row.disk_gb ?? "—"} GB`],
                ["Backups", row.backups_enabled == null ? "Unreported" : row.backups_enabled ? "Enabled" : "Disabled"],
                ["Hourly rate", price(row.hourly_cost)],
                ["Monthly quote", price(row.monthly_cost, 2)],
                ["Created", formatTime(row.created_at)], ["Billing started", formatTime(row.billing_start)],
                ["Billing ended", formatTime(row.billing_end)], ["Operation stage", row.stage],
                ["Provider ID", String(row.linode_id ?? row.vmid ?? "—")],
                ["Lease expiry", row.lease && row.lease !== "unknown" ? formatTime(row.lease.until) : null],
              ].map(([label, value]) => <div key={label}><dt className="text-xs text-muted-foreground">{label}</dt><dd className="break-words">{value || "—"}</dd></div>)}
            </dl>
            <div className="flex flex-wrap gap-2">
              {row.ip && <Button variant="outline" size="sm" onClick={async () => {
                try { await navigator.clipboard.writeText(row.ip!); toast.success("IP copied"); }
                catch { toast.error("Unable to copy IP"); }
              }}><Copy className="size-4" />{row.ip}</Button>}
              {row.provider === "linode" && row.linode_id && <Button variant="outline" size="sm" asChild>
                <a href={`https://cloud.linode.com/linodes/${row.linode_id}`} target="_blank" rel="noreferrer">Open in Linode <ExternalLink className="size-4" /></a>
              </Button>}
            </div>
            {row.lease === "unknown" && <p className="text-xs text-amber-500">Lock status unavailable. Commands require a successful operation lock.</p>}
            {locked && <p className="text-xs text-muted-foreground">Changes unavailable until the current lock clears and can be verified.</p>}
            {!action ? (
              <div className="flex flex-wrap items-center gap-2 border-t pt-4">
                {row.status === "stopped" && <Button size="sm" disabled={locked} onClick={() => setAction("start")}>Start</Button>}
                {row.status === "running" && <>
                  <Button size="sm" variant="outline" disabled={locked} onClick={() => setAction("reboot")}>Reboot</Button>
                  <Button size="sm" variant="outline" disabled={locked} onClick={() => setAction("stop")}>Shut down</Button>
                </>}
                <Button size="sm" className="ml-auto" variant="destructive" disabled={locked || row.status === "provisioning"} onClick={() => setAction("delete")}>{cleanup ? "Retry cleanup" : "Delete server"}</Button>
              </div>
            ) : (
              <div className="space-y-3 rounded-lg border p-4 text-sm">
                <h3 className="font-semibold">{cleanup && action === "delete" ? "Retry cleanup of" : verbs[action]} {row.name} for {row.owner_email || row.owner_id || "unassigned owner"}?</h3>
                {action === "delete" ? (
                  <label className="block">{cleanup ? "This retries billing and retained record cleanup." : "Permanent deletion removes the VM and its local disks."} Enter <strong>{row.name}</strong> to confirm.
                    <Input className="mt-2" autoComplete="off" disabled={busy} value={confirmation} onChange={e => setConfirmation(e.target.value)} />
                  </label>
                ) : <p>{action === "start" ? "This starts the customer's VM." : "This interrupts the customer's workloads."}</p>}
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant={action === "delete" ? "destructive" : "default"}
                    disabled={busy || locked || (action === "delete" && (!row.name || row.name !== confirmation))} onClick={submit}>
                    {busy ? "Submitting…" : cleanup && action === "delete" ? "Confirm cleanup" : "Confirm " + verbs[action].toLowerCase()}
                  </Button>
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => { setAction(null); setConfirmation(""); }}>Cancel</Button>
                </div>
              </div>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
