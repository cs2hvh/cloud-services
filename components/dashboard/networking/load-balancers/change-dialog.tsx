"use client";

import { useState, type FormEvent } from "react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  createLoadBalancer, loadBalancerCommand, type Backend, type Command, type Detail,
  type Inventory, type Listener, type Summary,
} from "@/lib/services/networking/load-balancers/schema";
import { api, danger, Field, input, muted, primary, secondary, send } from "./common";

export type Selection =
  | {action: "create" | "update" | "delete" | "listener.create"}
  | {action: "listener.update" | "listener.delete" | "backend.add"; listener: Listener}
  | {action: "backend.update" | "backend.remove"; listener: Listener; backend: Backend};

const titles: Record<Command["action"] | "create", string> = {
  create: "Create load balancer", update: "Edit load balancer", delete: "Delete load balancer",
  "listener.create": "Add listener", "listener.update": "Edit listener", "listener.delete": "Delete listener",
  "backend.add": "Add backend", "backend.update": "Edit backend", "backend.remove": "Remove backend",
};

function NumberField({label,name,min=1,max=65535,value}:{label:string;name:string;min?:number;max?:number;value:number}) {
  return <Field label={label}><input type="number" className={input} name={name} min={min} max={max} defaultValue={value} required/></Field>;
}

function ListenerSettings({ listener }: { listener?: Listener }) {
  const [protocol, setProtocol] = useState(listener?.protocol ?? "http");
  const [health, setHealth] = useState(listener?.check ?? "connection");
  return <>
    <div className="grid grid-cols-2 gap-3">
      <Field label="Protocol">
        <select className={input} name="protocol" value={protocol} disabled={!!listener} onChange={e => setProtocol(e.target.value as Listener["protocol"])}>
          <option value="tcp">TCP</option><option value="http">HTTP</option><option value="https">HTTPS</option>
        </select>
      </Field>
      <NumberField key={protocol} label="Listener port" name="port" value={listener?.port ?? (protocol === "https" ? 443 : 80)}/>
      <Field label="Algorithm">
        <select className={input} name="algorithm" defaultValue={listener?.algorithm ?? "roundrobin"}>
          <option value="roundrobin">Round robin</option><option value="leastconn">Least connections</option><option value="source">Source IP</option>
        </select>
      </Field>
      <Field label="Stickiness">
        <select key={protocol} className={input} name="stickiness" defaultValue={listener?.stickiness ?? "none"} disabled={protocol === "tcp"}>
          <option value="none">None</option>
          {protocol !== "tcp" && <><option value="table">Source table</option><option value="http_cookie">HTTP cookie</option></>}
        </select>
      </Field>
    </div>
    {protocol === "https" && <>
      <p className="text-[13px] leading-5 text-amber-200">TLS ends at the load balancer. Requests continue over private HTTP. {listener && "Leave both fields blank to keep the certificate."}</p>
      <Field label="Certificate and chain (PEM)"><textarea name="ssl_cert" className={input + " !h-24 py-2 font-mono text-xs"} autoComplete="off" spellCheck={false} required={!listener} maxLength={65536}/></Field>
      <Field label="Unencrypted private key (PEM)"><textarea name="ssl_key" className={input + " !h-24 py-2 font-mono text-xs"} autoComplete="off" spellCheck={false} required={!listener} maxLength={16384}/></Field>
      <p className={muted}>The platform forwards this pair for TLS termination. The dashboard does not save a copy.</p>
    </>}
    <Field label="Active health check">
      <select className={input} name="check" value={health} onChange={e => setHealth(e.target.value as Listener["check"])}>
        <option value="none">None</option><option value="connection">TCP connection</option>
        <option value="http">HTTP status</option><option value="http_body">HTTP response text</option>
      </select>
    </Field>
    {health.startsWith("http") && <Field label="Check path"><input className={input} name="check_path" required maxLength={255} defaultValue={listener?.check_path ?? "/"}/></Field>}
    {health === "http_body" && <Field label="Expected response text"><input className={input} required maxLength={255} name="check_body" defaultValue={listener?.check_body}/></Field>}
    <div className="grid gap-3 sm:grid-cols-3">
      <NumberField label="Interval (s)" name="check_interval" min={2} max={3600} value={listener?.check_interval ?? 10}/>
      <NumberField label="Timeout (s)" name="check_timeout" max={30} value={listener?.check_timeout ?? 3}/>
      <NumberField label="Attempts" name="check_attempts" max={30} value={listener?.check_attempts ?? 3}/>
    </div>
    <label className="flex items-center gap-2 text-sm"><input name="check_passive" type="checkbox" defaultChecked={listener?.check_passive ?? true}/>Detect failures from real requests</label>
  </>;
}

function bodyFor(form: FormData, selection: Selection, parent?: Summary) {
  const {action} = selection;
  const value = (name: string) => String(form.get(name) ?? "").trim();
  const number = (name: string) => Number(value(name));
  const basics = { label: value("label"), client_conn_throttle: number("throttle") };
  if (action === "create") return createLoadBalancer.safeParse({ ...basics, region: value("region"), confirm: true });
  const listener = "listener" in selection ? selection.listener : undefined;
  const command: Record<string,unknown> = { action, revision: parent?.revision, confirm: true };
  if (listener) command.listener_id = listener.id;
  if ("backend" in selection) command.backend_id = selection.backend.id;
  if (action === "delete") command.expected_label = form.get("expected");
  else if (action === "listener.delete") command.expected_port = number("expected");
  else if (action === "update") Object.assign(command, basics);
  else if (action === "listener.create" || action === "listener.update") {
    Object.assign(command, {
      port: number("port"), protocol: listener?.protocol ?? value("protocol"), algorithm: value("algorithm"),
      stickiness: value("stickiness") || "none", check: value("check"), check_interval: number("check_interval"),
      check_timeout: number("check_timeout"), check_attempts: number("check_attempts"), check_passive: form.has("check_passive"),
    });
    for (const field of ["check_path","check_body","ssl_cert","ssl_key"]) if (value(field)) command[field] = value(field);
  } else if (action !== "backend.remove") {
    if (action === "backend.add") command.server_id = number("server_id");
    Object.assign(command, { port: number("port"), weight: number("weight"), mode: value("mode") });
  }
  return loadBalancerCommand.safeParse(command);
}

export function ChangeDialog({ selection, detail, allowances, close, done }: {
  selection: Selection; detail?: Detail; allowances?: Inventory["allowances"];
  close: () => void; done: (item?: Summary) => void;
}) {
  const {action} = selection;
  const parent = detail?.balancer;
  const listener = "listener" in selection ? selection.listener : undefined;
  const backend = "backend" in selection ? selection.backend : undefined;
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const remove = action === "delete" || action === "listener.delete" || action === "backend.remove";
  const expected = action === "delete" ? parent?.label : action === "listener.delete" ? String(selection.listener.port) : null;
  const ready = expected ? confirm === expected : confirm === "yes";

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready || busy) return;
    const form = event.currentTarget;
    const parsed = bodyFor(new FormData(form), selection, parent);
    if (!parsed.success) {
      setError(action.startsWith("listener") ? "Check the fields. The timeout must be shorter than the interval. Provide both TLS fields when replacing a certificate." : "Check your settings and confirmation.");
      return;
    }
    setBusy(true);
    setError("");
    const body = JSON.stringify(parsed.data);
    for (const area of form.querySelectorAll("textarea")) area.value = "";
    try {
      const result = await send<{balancer?: Summary}>(parent ? api + "/" + parent.id : api, {
        method: "POST", headers: { "Content-Type":"application/json" }, body,
      });
      done(result.balancer);
    } catch (e) {
      setConfirm("");
      setError(e instanceof Error ? e.message : "Request could not be confirmed. Refresh before retrying.");
    } finally { setBusy(false); }
  }

  return <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
    <DialogContent className="vm-workspace max-h-[92dvh] overflow-y-auto rounded-[4px] border-white/10 bg-[#111216] text-zinc-100 sm:max-w-xl">
      <DialogHeader>
        <DialogTitle className="text-xl font-semibold">{titles[action]}</DialogTitle>
        <DialogDescription className="break-words text-zinc-400">
          {parent ? `${parent.label} · ${parent.region}` : "Choose a platform-funded region. Each new balancer reserves one slot."}
          {listener && ` · ${listener.protocol.toUpperCase()} :${listener.port}`}
        </DialogDescription>
      </DialogHeader>
      <form onSubmit={submit} className="space-y-4">
        <fieldset disabled={busy} className="min-w-0 space-y-4" onChange={() => setConfirm("")}>
          {(action === "create" || action === "update") && <>
            <Field label="Name">
              <input name="label" className={input} required minLength={3} maxLength={48} defaultValue={parent?.label}
                placeholder="production-web" pattern="[A-Za-z0-9][A-Za-z0-9_. \x2d]{1,46}[A-Za-z0-9]" />
            </Field>
            {action === "create" && <Field label="Region"><select name="region" defaultValue="" className={input} required>
              <option value="">Select a funded region</option>
              {allowances?.map(a => <option key={a.region} disabled={!a.available} value={a.region}>{a.region} · {a.available} available</option>)}
            </select></Field>}
            <NumberField label="Connection throttle per client IP" name="throttle" value={parent?.client_conn_throttle ?? 0} min={0} max={20}/>
            <p className={muted}>Use 1–20 connections per second or 0 to disable throttling.</p>
          </>}
          {(action === "listener.create" || action === "listener.update") && <ListenerSettings listener={listener}/>}
          {(action === "backend.add" || action === "backend.update") && listener && detail && <>
            {backend ? <p className="break-all text-sm">{backend.name}</p> :
              <Field label="Backend VM">
                <select className={input} required name="server_id" defaultValue="">
                  <option value="">Select a VM</option>
                  {detail.candidates.filter(vm => !listener.backends.some(n => n.server_id === vm.id)).map(vm =>
                    <option key={vm.id} value={vm.id}>{vm.name} · #{vm.id} · {vm.status}</option>)}
                </select>
              </Field>}
            <p className={muted}>Check that the service and firewall on this VM allow connections from the balancer.</p>
            <div className="grid grid-cols-2 gap-3">
              <NumberField label="Backend port" name="port" value={backend?.port ?? (listener.protocol === "https" ? 80 : listener.port)}/>
              <NumberField label="Weight (1–255)" name="weight" value={backend?.weight ?? 100} max={255}/>
            </div>
            <Field label="Traffic mode"><select className={input} required name="mode" defaultValue={backend?.mode ?? "accept"}>
              <option value="accept">Accept traffic</option><option value="drain">Drain new connections</option>
              <option value="backup">Standby backup</option><option value="reject">Reject traffic</option>
            </select></Field>
          </>}
          {remove && <p className="text-sm leading-relaxed text-amber-100">
            {action === "delete" ? "This permanently removes the public endpoint. Update DNS records before deletion."
              : action === "listener.delete" ? "This permanently removes the listener and its TLS configuration."
                : `Remove ${backend?.name} on port ${backend?.port} from this listener. The VM remains intact.`}
          </p>}
        </fieldset>
        {expected ? <Field label={`Type ${expected} to confirm`}>
          <input name="expected" required autoComplete="off" className={input} value={confirm} onChange={e => setConfirm(e.target.value)} />
        </Field> : <label className="flex items-start gap-2.5 text-sm">
          <input type="checkbox" className="mt-0.5 size-4 shrink-0" checked={ready} disabled={busy} onChange={e => setConfirm(e.target.checked ? "yes" : "")}/>
          {action === "create" ? "Use one slot from my platform-funded allowance." : "I confirm this change and its impact on traffic."}
        </label>}
        {error && <p role="alert" className="text-sm text-amber-200">{error}</p>}
        <DialogFooter className="gap-2">
          <button type="button" disabled={busy} className={secondary} onClick={close}>Cancel</button>
          <button type="submit" className={remove ? danger : primary} disabled={!ready || busy}>{busy ? "Verifying…" : titles[action]}</button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
