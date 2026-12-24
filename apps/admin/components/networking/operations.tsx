"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@admin/components/page-header";
import { Field, Machine, Owner, State, ScopeActions, field, small, time, useInventory } from "./common";
import { kinds, labelOf, products, states, views, type Inventory, type Item, type View, limit as pageSize } from "./types";
import { ApprovalDialog, type Lookup } from "./approval";

const header = "pb-3 pr-5 text-xs font-medium text-muted-foreground";
const cell = "py-3 pr-5 align-middle";
const regional = (view:View) => view==="balancers" || view==="quotas";

function change(values:Record<string,string>) {
  const url=new URL(window.location.href);
  for (const [name,value] of Object.entries(values)) {
    if (value) url.searchParams.set(name,value);
    else url.searchParams.delete(name);
  }
  window.history.replaceState(null,"",url.pathname+url.search);
}

export function RegistryTable({items,view,open}:{items:Item[];view:View;open:(item:Item)=>void}) {
  if(!items.length)return <div className="py-12 text-center text-sm text-muted-foreground">No records match the selected filters.</div>;
  return <div className="overflow-x-auto">
    <table className="w-full min-w-[890px] text-left text-sm">
      <thead><tr>
        {["Resource","Customer","Region","State",view==="changes"?"Decision":"Details",
          view==="allowances"?"Created":"Last change","Actions"].map(name=><th key={name} className={header}>{name}</th>)}
      </tr></thead>
      <tbody>{items.map(item=>(
        <tr key={item.ref} className="border-t border-border/80 hover:bg-muted/20">
          <td className={cell+" max-w-64"}>
            <p className="font-medium">{labelOf(item.kind)}</p>
            {item.vm ? <Machine vm={item.vm} name={item.name}/> : item.name && <p className="break-all">{item.name}</p>}
            {view==="changes"&&<p className={small}>Receipt #{item.ref}</p>}
          </td>
          <td className={cell}><Owner id={item.owner}/></td>
          <td className={cell+" font-mono text-xs"}>{item.region}</td>
          <td className={cell}><State value={item.state}/></td>
          <td className={cell+" max-w-48 break-words"}>{item.description.replaceAll("_"," ")}</td>
          <td className={cell+" text-xs text-muted-foreground"}>{time(item.time)}</td>
          <td className="py-3">{item.state==="review"||item.state==="pending" ?
            <span className="text-xs text-muted-foreground">Verify first</span> : <ScopeActions item={item} open={open}/>}</td>
        </tr>
      ))}</tbody>
    </table>
  </div>;
}

export function NetworkOperations() {
  const params=useSearchParams();
  const requested=params.get("view")??"resources";
  const view=Object.hasOwn(views,requested)?requested as View:"resources";
  const owner=params.get("owner")??"";
  const vm=regional(view)?"":params.get("vm")??"";
  const region=params.get("region")??"";
  const state=params.get("state")??"";
  const kind=regional(view)?"":params.get("kind")??"";
  const page=Number(params.get("page")||"1");
  const search=new URLSearchParams({view,page:String(page)});
  for(const [k,v] of Object.entries({owner,region,vm,state,kind}))if(v)search.set(k,v);
  const {loading,error,data,refresh}=useInventory<Inventory>(search.toString());
  const [look,setLook]=useState<Lookup|null>(null);
  const [receipt,setReceipt]=useState<number|null>(null);
  const filter=(event:FormEvent<HTMLFormElement>)=>{
    event.preventDefault();
    const fields=new FormData(event.currentTarget);
    const read=(k:string)=>String(fields.get(k)??"").trim();
    change({vm:read("vm"),owner:read("owner"),region:read("region"),page:""});
  };
  function open(item:Item) {
    const kind=item.kind==="vpc_link" ? "vpc" : item.kind;
    if(item.vm&&Object.hasOwn(products,kind)) setLook({type:"grant",vm:String(item.vm),kind:kind as keyof typeof products});
    else if(!item.vm) setLook({type:"quota",owner:item.owner,region:item.region});
  }
  return <div className="min-w-0">
    <PageHeader title="Networking" description="Inspect VM networking and fund new capacity. Allowance changes never modify provider resources."/>
    <nav aria-label="Networking registries" className="mb-5 flex gap-1 overflow-x-auto border-b">
      {(Object.keys(views) as View[]).map(key=>(
        <button key={key} type="button" aria-current={view===key?"page":undefined}
          className={`shrink-0 border-b-2 px-3 py-3 text-sm font-medium ${view===key?"border-[#3987e5] text-foreground":"border-transparent text-muted-foreground hover:text-foreground"}`}
          onClick={()=>change({view:key,state:"",kind:"",page:"",vm:regional(key)?"":vm})}>
          {views[key]}
        </button>
      ))}
    </nav>
    <div className="mb-4 flex flex-wrap gap-2">
      <Button size="sm" onClick={()=>setLook({type:"grant",vm,kind:Object.hasOwn(products,kind)?kind as keyof typeof products:"vpc"})}>Manage VM allowance</Button>
      <Button variant="outline" size="sm" onClick={()=>setLook({type:"quota",owner,region})}>Manage regional quota</Button>
      <Button variant="outline" size="sm" asChild><Link href="/servers" prefetch={false}>Server inventory</Link></Button>
      <Button variant="outline" size="sm" asChild><Link href="/servers/linode" prefetch={false}>Linode console</Link></Button>
    </div>
    {receipt!==null&&<div role="status" className="mb-4 flex flex-wrap items-center gap-3 border border-emerald-500/30 p-3 text-sm">
      Saved approval #{receipt}.
      <button type="button" className="underline" onClick={()=>{setReceipt(null);change({view:"changes",vm:"",owner:"",region:"",kind:"",page:"",state:""});}}>View history</button>
    </div>}
    <section className="min-w-0 space-y-4 rounded-xl border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-heading text-base font-semibold">{views[view]}
          {data&&<span className="ml-2 text-sm font-normal text-muted-foreground">{data.total.toLocaleString()} records</span>}
        </h2>
        <Button size="sm" variant="outline" disabled={loading} onClick={refresh}>Refresh</Button>
      </div>
      <form key={search.toString()} onSubmit={filter} className="flex flex-wrap items-end gap-2">
        <div className="min-w-40 flex-1">
          <Field label="Customer UUID"><input name="owner" className={field} defaultValue={owner} autoComplete="off" placeholder="All customers" maxLength={36}/></Field>
        </div>
        {!regional(view)&&<div className="w-28">
          <Field label="VM ID"><input name="vm" inputMode="numeric" pattern="[1-9][0-9]*" className={field} defaultValue={vm} placeholder="All VMs"/></Field>
        </div>}
        <div className="w-32">
          <Field label="Region code"><input name="region" className={field} defaultValue={region} placeholder="us-east" maxLength={48}/></Field>
        </div>
        <Button size="sm" type="submit">Search</Button>
        <Button size="sm" variant="ghost" type="button" onClick={event=>{
          event.currentTarget.form?.reset();change({owner:"",vm:"",region:"",state:"",kind:"",page:""});
        }}>Clear filters</Button>
      </form>
      <div className="flex flex-wrap items-center gap-2">
        {!regional(view)&&<select aria-label="Resource type" className={field+" max-w-56"} value={kind} onChange={e=>change({kind:e.target.value,page:""})}>
          <option value="">All resource types</option>
          {Object.entries(view==="allowances"?products:kinds).filter(([name])=>view==="changes" ? name!=="vpc_link":name!=="load_balancer").map(([name,label])=><option key={name} value={name}>{label}</option>)}
        </select>}
        {["",...states[view]].map(value=><Button key={value} variant={state===value?"secondary":"ghost"} size="sm" className="capitalize"
          aria-pressed={state===value} onClick={()=>change({state:value,page:""})}>{value||"All"}</Button>)}
      </div>
      <p className={small}>{view==="changes"?"Confirmed operator changes. Use the receipt in Audit Logs to identify the operator.":
        view==="allowances"?"Each included product permits one slot on that VM. An allowance does not guarantee provider availability.":
        view==="quotas"?"Review a quota for its current usage. Pending and review records consume slots until resolved.":
        "Pending or review requires manual verification against the provider before retrying a change. Times use your local time zone."}</p>
      {loading ? <p role="status" className={small}>Loading registry…</p>:error||!data ?
        <p role="alert" className="text-sm text-amber-500">{error||"Registry unavailable."}</p>:
        <RegistryTable view={view} items={data.rows} open={open}/>}
      {data&&data.total>0&&<nav aria-label="Registry pages" className="flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground">
        <span>{Math.min((page-1)*pageSize+1,data.total)}–{Math.min(page*pageSize,data.total)} of {data.total}</span>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" disabled={page<=1} onClick={()=>change({page:String(Math.min(data.pages,page-1))})}>Previous</Button>
          <Button variant="outline" size="sm" disabled={page>=data.pages} onClick={()=>change({page:String(page+1)})}>Next</Button>
        </div>
      </nav>}
    </section>
    {look&&<ApprovalDialog initial={look} close={()=>setLook(null)} done={id=>{setLook(null);setReceipt(id);refresh();}}/>}
  </div>;
}
