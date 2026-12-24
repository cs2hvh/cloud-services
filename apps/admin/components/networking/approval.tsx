"use client";

import { useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, Machine, Owner, State, field, request, small } from "./common";
import { products, type Prepared, type Product } from "./types";

export type Lookup =
  | { type:"grant"; vm:string; kind:Product }
  | { type:"quota"; owner:string; region:string };

function Check({name,children,optional=false}:{name:string;children:React.ReactNode;optional?:boolean}) {
  return <label className="flex items-start gap-2 text-sm leading-5">
    <input type="checkbox" className="mt-1 size-4 shrink-0" required={!optional} name={name}/>{children}
  </label>;
}

function Uuid({name,label}:{name:string;label:string}) {
  return <Field label={label}><input name={name} required className={field} maxLength={36} placeholder="UUID" autoComplete="off"
    pattern="[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}"/></Field>;
}

function NumberField({name,label,max=999999999999999}:{name:string;label:string;max?:number}) {
  return <Field label={label}><input name={name} type="number" required className={field} min={1} max={max}/></Field>;
}

function GrantFields({view}:{view:Extract<Prepared,{type:"grant"}>}) {
  const [dedicated,setDedicated]=useState(false);
  switch(view.kind) {
    case "vpc": return <>
      <Field label="New VPC interface policy">
        <select value={dedicated?"dedicated":"default"} onChange={event=>setDedicated(event.target.value==="dedicated")} className={field}>
          <option value="default">Provider default</option>
          <option value="dedicated">Dedicated policy</option>
        </select>
      </Field>
      {dedicated?<div className="space-y-3">
        <NumberField name="firewall_id" label="Dedicated firewall ID"/>
        <Uuid name="firewall_binding" label="Firewall binding UUID"/>
        <p className={small}>The policy must be enabled, unassigned and separate from account defaults. Use exactly the panel, owner, VM and vm-vpc binding tags.</p>
        <Check name="policy">I verified this dedicated policy and its owner and VM tags.</Check>
      </div>:<Check name="policy">I verified that the account has a suitable default VPC firewall or this VM uses a legacy profile.</Check>}
    </>;
    case "vlan": return <>
      <Uuid name="group" label="VLAN group UUID"/>
      <p className={small}>Reuse a group only for the same customer and region.</p>
    </>;
    case "firewall": return <>
      <Field label="Verified management source"><input className={field} name="management" required placeholder="IPv4 address with /32" maxLength={18}/></Field>
      <NumberField name="port" label="Management TCP port" max={65535}/>
      <Check name="recovery_verified">I verified the management source, port and out-of-band recovery path.</Check>
      <details>
        <summary className="cursor-pointer text-sm">Additional firewall permissions</summary>
        <div className="mt-2 space-y-2">
          <Check name="allow_disable" optional>Permit disabling the policy.</Check>
          <Check name="allow_open_inbound" optional>Permit an inbound default of accept.</Check>
          <Check name="allow_restricted_outbound" optional>Permit an outbound default of drop with protected recovery traffic.</Check>
        </div>
      </details>
    </>;
    case "lb_node": return <>
      <p className={small}>For an existing operator-provisioned backend pool. This does not fund creation of a load balancer.</p>
      <div className="grid grid-cols-2 gap-2">
        <NumberField name="balancer" label="Existing balancer ID"/><NumberField name="listener" label="Listener ID"/>
      </div>
      <Uuid name="binding" label="Pool binding UUID"/>
      <Field label="Approved backend port">
        <select name="port" className={field} required defaultValue="">
          <option value="">Select port</option>{[80,443,8080,8443].map(port=><option key={port}>{port}</option>)}
        </select>
      </Field>
      <Check name="listener_verified">I verified ownership, listener settings and the private backend address.</Check>
    </>;
    case "ipv4_share": return <Check name="failover_ready">I verified compatible failover configuration.</Check>;
    case "ipv6_range": return <Field label="IPv6 prefix"><select name="prefix" className={field} required defaultValue="">
      <option value="">Choose prefix</option><option value="64">/64</option><option value="56">/56</option>
    </select></Field>;
    case "upgrade": return <Check name="upgrade">I verified the customer has approved a permanent interface upgrade.</Check>;
    case "public_ipv4": return <Check name="extra_ip">I verified supplier approval and additional IPv4 capacity.</Check>;
    case "reserved_ipv4": return <Check name="reserved_ip">I verified ongoing reservation costs and address availability.</Check>;
    default: return null;
  }
}

export function grantConfiguration(kind:Product, values:FormData) {
  const text=(name:string)=>String(values.get(name)??"").trim();
  switch(kind) {
    case "firewall": return { management:text("management"),port:Number(text("port")),recovery_verified:values.has("recovery_verified"),
      allow_disable:values.has("allow_disable"),allow_open_inbound:values.has("allow_open_inbound"),
      allow_restricted_outbound:values.has("allow_restricted_outbound") };
    case "vpc": return values.has("firewall_id") ? {firewall_id:Number(text("firewall_id")),firewall_binding:text("firewall_binding")} : {};
    case "vlan": return {group:text("group")};
    case "lb_node": return {balancer:Number(text("balancer")),listener:Number(text("listener")),port:Number(text("port")),binding:text("binding")};
    case "ipv6_range": return {prefix:Number(text("prefix"))};
    case "ipv4_share": return {failover_ready:values.has("failover_ready")};
    default: return {};
  }
}

function Approval({view,busy,save,back}:{view:Prepared;busy:boolean;save:(body:object)=>void;back:()=>void}) {
  const [enable,setEnable]=useState(!view.enabled);
  const [amount,setAmount]=useState("");
  const funded=view.type==="quota"?Number(amount)>0:enable;
  const same=view.type==="quota" && view.limit===Number(amount) && view.enabled===funded;
  const confirm=view.type==="quota"?view.owner:view.name;
  function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    const values=new FormData(event.currentTarget);
    save({
      revision:view.revision,confirm:values.get("confirm"),reason:values.get("reason"),type:view.type,
      funded:values.has("funded"),acknowledged:values.has("acknowledged"),
      ...(view.type==="quota" ? {limit:Number(amount),owner:view.owner,region:view.region} : {
        vm:view.vm,kind:view.kind,enabled:enable,config:enable?grantConfiguration(view.kind,values):{},
      }),
    });
  }
  return <form className="space-y-4" onSubmit={submit}>
    <div className="space-y-2 rounded-lg border bg-muted/20 p-3 text-sm">
      <div className="flex flex-wrap justify-between gap-2"><strong>{view.type==="grant"?products[view.kind]:"Load balancer quota"}</strong><State value={view.enabled?"enabled":"disabled"}/></div>
      <div className="flex flex-wrap gap-2">
        {view.type==="grant"&&<Machine vm={view.vm} name={view.name}/>}
        <span>{view.region}</span>
      </div>
      <Owner id={view.owner} full/>
      <p className={small}>{view.current}{view.type==="quota" && " · "+view.used+" of "+view.limit+" slots used"}</p>
    </div>
    <fieldset disabled={busy} className="min-w-0 space-y-3">
      {view.type==="grant" ? <>
        {view.enabled&&<Field label="Requested change">
          <select className={field} value={enable?"replace":"disable"} onChange={e=>setEnable(e.target.value==="replace")}>
            <option value="disable">Disable this allowance</option><option value="replace">Replace the entire configuration</option>
          </select>
        </Field>}
        {enable && <GrantFields view={view}/>}
      </> : <>
        <Field label="New regional limit">
          <input type="number" min={view.used} max={view.eligible?2147483647:0} className={field} required value={amount}
            onChange={event=>setAmount(event.target.value)}/>
        </Field>
        <p className={small}>{view.eligible?"A zero limit disables new allocations. Pending and review records count toward usage.":
          "The customer or region cannot receive funding. Only an unused quota may be disabled."}</p>
      </>}
      <Field label="Reason or ticket reference">
        <input name="reason" required minLength={8} maxLength={240} className={field} placeholder="Minimum 8 characters. No secrets."/>
      </Field>
      {funded && <Check name="funded">I verified supplier costs, entitlements, limits and approved platform funding.</Check>}
      <Check name="acknowledged">I verified the customer, region and requested change.</Check>
      <Field label={"Type "+confirm+" to confirm"}>
        <input name="confirm" required autoComplete="off" className={field}/>
      </Field>
    </fieldset>
    <DialogFooter>
      <Button type="button" variant="outline" onClick={back} disabled={busy}>Back</Button>
      <Button type="submit" disabled={busy||same}>{busy?"Saving…":funded?"Approve funding":"Disable"}</Button>
    </DialogFooter>
  </form>;
}

export function ApprovalDialog({initial,close,done}:{initial:Lookup;close:()=>void;done:(receipt:number)=>void}) {
  const [lookup,setLookup]=useState(initial);
  const [view,setView]=useState<Prepared|null>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [uncertain,setUncertain]=useState(false);
  const locked=useRef(false);
  async function lookupRecord(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked.current) return;
    locked.current=true; setBusy(true); setError("");
    try {
      const query=lookup.type==="grant"?new URLSearchParams({prepare:"grant",vm:lookup.vm,kind:lookup.kind}):
        new URLSearchParams({prepare:"quota",owner:lookup.owner,region:lookup.region});
      setView(await request<Prepared>("?"+query));
    } catch(e) {
      setError(e instanceof Error ? e.message : "Could not verify the selection.");
    } finally {locked.current=false;setBusy(false);}
  }
  async function save(body:object) {
    if (locked.current || uncertain) return;
    locked.current=true; setBusy(true); setError("");
    try {
      const result=await request<{receipt:number;ok:boolean}>("",{
        method:"POST",headers:{"content-type":"application/json","x-network-review":"confirmed"},body:JSON.stringify(body),
      });
      if (!result.ok || !Number.isSafeInteger(result.receipt)) throw new Error("Approval not verified. Inspect approval history first.");
      done(result.receipt);
    } catch(e) {
      setUncertain(true);
      setError(e instanceof Error?e.message:"Change unconfirmed. Inspect approval history before retrying.");
    } finally {locked.current=false;setBusy(false);}
  }
  return <Dialog open onOpenChange={v=>{if(!v&&!busy)close();}}>
    <DialogContent className="max-h-[92dvh] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>{lookup.type==="grant"?"VM allowance":"Regional load balancer quota"}</DialogTitle>
        <DialogDescription>Check the current approval first. Saving records an operator decision and cannot create or modify a provider resource.</DialogDescription>
      </DialogHeader>
      {error&&<p className="text-sm text-amber-500" role="alert">{error}</p>}
      {uncertain ? <Button type="button" variant="outline" onClick={close}>Return to registry</Button>
        : view ? <Approval view={view} save={save} busy={busy} back={()=>{setView(null);setError("");}}/>
        : <form onSubmit={lookupRecord} className="space-y-4">
          <fieldset disabled={busy} className="min-w-0 space-y-3">
            {lookup.type==="grant" ? <>
              <Field label="Local VM ID">
                <input type="number" min={1} className={field} required value={lookup.vm} onChange={e=>setLookup({...lookup,vm:e.target.value})}/>
              </Field>
              <Field label="Product">
                <select className={field} value={lookup.kind} onChange={e=>setLookup({...lookup,kind:e.target.value as Product})}>
                  {Object.entries(products).map(([k,label])=><option value={k} key={k}>{label}</option>)}
                </select>
              </Field>
            </> : <>
              <Field label="Customer UUID">
                <input className={field} required value={lookup.owner} maxLength={36} onChange={e=>setLookup({...lookup,owner:e.target.value.trim()})}/>
              </Field>
              <Field label="Region code">
                <input className={field} required placeholder="us-east" value={lookup.region} maxLength={48}
                  onChange={e=>setLookup({...lookup,region:e.target.value.trim().toLowerCase()})}/>
              </Field>
            </>}
          </fieldset>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={close}>Cancel</Button>
            <Button type="submit" disabled={busy}>{busy?"Checking…":"Review current approval"}</Button>
          </DialogFooter>
        </form>}
    </DialogContent>
  </Dialog>;
}
