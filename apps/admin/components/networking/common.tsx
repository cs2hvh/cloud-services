"use client";

import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import type { Item } from "./types";

export const field = "h-9 w-full min-w-0 rounded-md border border-input bg-background px-3 text-sm text-foreground [color-scheme:dark] disabled:opacity-50";
export const small = "text-xs leading-5 text-muted-foreground";
export const link = "font-medium text-[#86b6ef] hover:underline";
export const control = "h-9 min-w-0 max-w-full rounded-md border border-input bg-background px-3 text-sm text-foreground [color-scheme:dark]";
export const time = (date:string)=>new Date(date).toLocaleString();
export const compact = (id:string)=>id.slice(0,8)+"…"+id.slice(-4);

export function Field({label,children}:{label:string;children:ReactNode}) {
  return <label className="flex min-w-0 flex-col gap-1.5"><span className={small}>{label}</span>{children}</label>;
}

export function Owner({id,full=false}:{id:string;full?:boolean}) {
  return <Link prefetch={false} className={link+" break-all font-mono text-xs"} href={"/users/"+encodeURIComponent(id)} title={id}>
    {full?id:compact(id)}
  </Link>;
}

export function Machine({vm,name}:{vm:number;name?:string|null}) {
  return <Link prefetch={false} className={link+" break-all"} href={"/servers?vm="+vm}>{name || "VM #"+vm}</Link>;
}

export function State({value}:{value:string}) {
  const tone=value==="review"||value==="failed"?"text-rose-500":value==="pending"?"text-amber-500":
    value==="active"||value==="enabled"?"text-emerald-500":"text-muted-foreground";
  return <span className={tone+" inline-flex items-center gap-2 text-xs font-semibold capitalize"}>
    <i className="size-1.5 rounded-full bg-current" aria-hidden="true"/>{value}
  </span>;
}

export async function request<T>(path:string,init?:RequestInit) {
  const response=await fetch("/api/admin/networking"+path,{cache:"no-store",...init});
  const data=await response.json().catch(()=>null);
  if (!response.ok || !data) {
    throw new Error(typeof data?.error==="string"?data.error:"Network operation unavailable.");
  }
  return data as T;
}

export function useInventory<T>(query:string) {
  const [version,setVersion]=useState(0);
  const key=query+"#"+version;
  const [last,setLast]=useState<{key:string;data?:T;error?:string}>();
  useEffect(()=>{
    const controller=new AbortController();
    request<T>("?"+query,{signal:controller.signal}).then(
      data=>{if (!controller.signal.aborted) setLast({key,data});},
      error=>{if (!controller.signal.aborted) setLast({key,error:error instanceof Error?error.message:"Request unavailable."});},
    );
    return ()=>controller.abort();
  },[key,query]);
  return {loading:last?.key!==key,data:last?.key===key?last.data:null,error:last?.key===key?last.error:null,refresh:()=>setVersion(v=>v+1)};
}

export function ScopeActions({item,open}:{item:Item;open:(item:Item)=>void}) {
  return <Button size="sm" variant="outline" onClick={()=>open(item)}>{item.vm?"Manage allowance":"Review quota"}</Button>;
}
