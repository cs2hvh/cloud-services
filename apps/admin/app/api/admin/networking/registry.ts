import { createHash } from "node:crypto";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { products, views, kinds, states, limit, type Item, type Product, type View } from "@admin/components/networking/types";

export class Problem extends Error {
  constructor(public status: number, message: string) { super(message); }
}
export const revision = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const id = z.number().int().positive().safe();
export const uuid = z.string().uuid().transform(value => value.toLowerCase());
export const region = z.string().regex(/^[a-z0-9-]{2,48}$/);
const numbers = z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(id);
const product = z.custom<Product>(v => typeof v === "string" && Object.hasOwn(products, v));
const shared = z.object({ owner: uuid.optional(), region: region.optional(), vm: numbers.optional() });
export const list = shared.extend({
  view: z.custom<View>(v => typeof v === "string" && Object.hasOwn(views,v)),
  page: numbers.pipe(z.number().max(1000000)).optional().default("1"),
  kind: z.string().optional(), state: z.string().optional(),
}).strict().superRefine((q, ctx) => {
  if (!Object.hasOwn(views,q.view) || (q.state && !states[q.view].includes(q.state)) ||
      (q.kind && (!Object.hasOwn(kinds, q.kind) || (q.view === "allowances" && !Object.hasOwn(products,q.kind)))) ||
      ((q.view === "balancers" || q.view === "quotas") && (q.vm || q.kind)))
    ctx.addIssue({code:"custom",message:"Invalid filters"});
});
export const prepare = z.union([
  z.object({ prepare:z.literal("grant"), vm:numbers, kind:product }).strict(),
  z.object({ prepare:z.literal("quota"), owner:uuid, region }).strict(),
]);
const common = {
  reason:z.string().trim().min(8).max(240), confirm:z.string().min(1).max(160),
  revision:z.string().regex(/^[a-f0-9]{64}$/), funded:z.boolean(), acknowledged:z.literal(true),
};
const port = z.number().int().min(1).max(65535);
const ref = id.max(999999999999999);
const noOptions = z.object({}).strict();
const configs = {
  vpc: z.union([noOptions, z.object({ firewall_id:ref, firewall_binding:uuid }).strict()]),
  vlan: z.object({ group:uuid }).strict(),
  firewall: z.object({
    management: z.string().refine(value => value.endsWith("/32") && !value.startsWith("0.") &&
      z.string().ip({version:"v4"}).safeParse(value.slice(0,-3)).success),
    port, recovery_verified:z.literal(true),
    allow_disable:z.boolean().optional(), allow_open_inbound:z.boolean().optional(),
    allow_restricted_outbound:z.boolean().optional(),
  }).strict(),
  lb_node: z.object({ balancer:ref, listener:ref, binding:uuid, port:port.refine(n=>[80,443,8080,8443].includes(n)) }).strict(),
  ipv6_range:z.object({prefix:z.union([z.literal(56),z.literal(64)])}).strict(),
  ipv4_share:z.object({failover_ready:z.literal(true)}).strict(),
  upgrade:noOptions, public_ipv4:noOptions, private_ipv4:noOptions, reserved_ipv4:noOptions,
};
export const command = z.discriminatedUnion("type", [
  z.object({ ...common, type:z.literal("grant"), vm:id, kind:product, enabled:z.boolean(),
    config:z.record(z.string(),z.unknown()) }).strict(),
  z.object({ ...common, type:z.literal("quota"), owner:uuid, region, limit:z.number().int().min(0).max(2147483647) }).strict(),
]).superRefine((value,ctx)=>{
  if (value.type==="grant") {
    if (!Object.hasOwn(products,value.kind) || value.enabled !== value.funded || !(value.enabled ? configs[value.kind] : noOptions).safeParse(value.config).success)
      ctx.addIssue({code:"custom",message:"Invalid allowance"});
  } else if (value.funded !== (value.limit>0) || value.confirm !== value.owner) {
    ctx.addIssue({code:"custom",message:"Invalid quota"});
  }
});
export type Command = z.infer<typeof command>;

type DbError = { code?:string } | null;
export function ensureRead(error:DbError) {
  if (error?.code === "42P01" || error?.code === "PGRST205") {
    throw new Problem(503,"This registry is not installed. Check the networking migrations.");
  }
  if (error) throw new Problem(503,"Registry unavailable. Refresh before retrying.");
}

function describe(kind:string, raw:unknown) {
  if (typeof raw !== "object" || !raw) return "Check configuration";
  const config = raw as Record<string,unknown>;
  switch(kind) {
    case "vpc": return config.firewall_id ? "Dedicated interface policy" : "Default interface policy";
    case "firewall": return ["Managed policy",config.allow_disable && "disable allowed",
      config.allow_open_inbound && "default allow available",config.allow_restricted_outbound && "restricted egress available"].filter(Boolean).join(" · ");
    case "ipv6_range": return "/" + String(config.prefix ?? "?");
    case "lb_node": return "Existing listener";
    case "vlan": return "Private group";
    default: return "One included slot";
  }
}
const tables = {
  resources: ["compute_vm_network_resources","id,owner_id,region,server_id,kind,state,action,updated_at","updated_at"],
  allowances: ["compute_vm_network_allowances","server_id,owner_id,kind,included,created_at,servers!inner(id,location,name,owner_id)","created_at"],
  balancers: ["compute_load_balancers","id,owner_id,region,label,state,pending_action,updated_at","updated_at"],
  quotas: ["compute_load_balancer_allowances","owner_id,region,max_balancers,platform_funded,updated_at","updated_at"],
  changes: ["compute_network_admin_events","id,owner_id,region,server_id,kind,enabled,new_limit,previous_limit,previous_enabled,created_at","created_at"],
} as const;
type Raw = Record<string,unknown>;
const stateName = (enabled:unknown) => enabled === true ? "enabled" : enabled === false ? "disabled" : "unknown";
const unavailable = () => new Problem(503,"Incomplete inventory. Refresh before retrying.");
export async function inventory(db:SupabaseClient, q:z.infer<typeof list>) {
  const [table,fields,time]=tables[q.view];
  const start = (q.page-1)*limit;
  let query = db.from(table).select(fields,{count:"exact"});
  if (q.owner) query=query.eq("owner_id",q.owner);
  if (q.region) query=query.eq(q.view==="allowances" ? "servers.location":"region", q.region);
  if (q.vm) query=query.eq("server_id",q.vm);
  if (q.kind) query=query.eq("kind",q.kind);
  if (q.state) {
    if (q.view==="resources" || q.view==="balancers") query=query.eq("state",q.state);
    else query=query.eq(q.view==="allowances" ? "included" : q.view==="quotas" ? "platform_funded" : "enabled",q.state==="enabled");
  }
  query=query.order(time,{ascending:false});
  if (q.view==="allowances") query=query.order("server_id").order("kind");
  else if(q.view==="quotas") query=query.order("owner_id").order("region");
  else query=query.order("id");
  const { data,count,error } = await query.range(start,start+limit-1);
  ensureRead(error);
  if (!data || count==null || data.length !== Math.max(0,Math.min(limit,count-start))) throw unavailable();
  const rows=(data as unknown as Raw[]).map((row): Item=>{
    const attached = q.view==="allowances" ? row.servers as Raw : null;
    const owner=uuid.parse(row.owner_id);
    const location=region.parse(attached?.location ?? row.region);
    const vm=row.server_id==null?null:id.parse(row.server_id);
    if ((q.owner && owner!==q.owner)||(q.region && location!==q.region)||(q.vm && vm!==q.vm)||
      (attached && (attached.id!==vm || attached.owner_id!==owner))) throw unavailable();
    let state = String(row.state), description=String(row.action ?? "—"), name:string|null=null;
    if (q.view==="allowances") {
      state=stateName(row.included); description="One slot per VM"; name=String(attached?.name ?? "");
    } else if (q.view==="balancers") {
      description=String(row.pending_action ?? "—"); name=String(row.label);
    } else if(q.view==="quotas") {
      state=stateName(row.platform_funded); description="Limit · "+row.max_balancers;
    } else if(q.view==="changes") {
      state=stateName(row.enabled);
      description=row.new_limit==null ? (row.previous_enabled==null ? "New allowance" : "Allowance changed") :
        "Limit · "+(row.previous_limit ?? 0)+" → "+row.new_limit;
    }
    if (!states[q.view].includes(state) || (q.state && q.state!==state)) throw unavailable();
    return { ref:String(row.id ?? [owner,location,vm,row.kind].join(":")),owner,vm,name,region:location,
      kind:String(row.kind ?? "load_balancer"),state,description,time:String(row[time]) };
  });
  return { rows,total:count,page:q.page,pages:Math.ceil(count/limit) };
}

export async function machine(db:SupabaseClient, vm:number, kind:Product) {
  const [{data:server,error},{data:prior,error:grantError}]=await Promise.all([
    db.from("servers").select("id,name,owner_id,linode_id,status,location,provider,billing_end")
      .eq("id",vm).maybeSingle(),
    db.from("compute_vm_network_allowances").select("owner_id,config,approved_by,created_at,included")
      .eq("server_id",vm).eq("kind",kind).maybeSingle(),
  ]);
  ensureRead(error); ensureRead(grantError);
  if (!server || server.id!==vm || server.provider!=="linode" || server.billing_end!=null ||
    !["running","stopped"].includes(server.status) || !id.safeParse(server.linode_id).success ||
    !uuid.safeParse(server.owner_id).success || !region.safeParse(server.location).success ||
    !server.name || (prior && prior.owner_id!==server.owner_id)) {
    throw new Problem(409,"Choose a running or stopped Linode VM with a confirmed owner.");
  }
  const view = {
    type:"grant" as const, vm, kind, owner:String(server.owner_id), region:String(server.location),
    name:String(server.name), enabled:prior?.included===true, revision:revision([kind,server,prior]),
    current:prior ? describe(kind,prior.config) : "No allowance on file",
  };
  return { prior, view, instance:server.linode_id };
}

export async function quota(db:SupabaseClient, owner:string, location:string) {
  const [user,place,existing,usage]=await Promise.all([
    db.from("user_profiles").select("id,suspend").eq("id",owner).maybeSingle(),
    db.from("linode_regions").select("id,status,is_active,capabilities").eq("id",location).maybeSingle(),
    db.from("compute_load_balancer_allowances").select("owner_id,region,max_balancers,platform_funded,updated_at")
      .eq("owner_id",owner).eq("region",location).maybeSingle(),
    db.from("compute_load_balancers").select("id",{count:"exact",head:true})
      .eq("owner_id",owner).eq("region",location).in("state",["active","pending","review"]),
  ]);
  for (const result of [user,place,existing,usage]) ensureRead(result.error);
  if (user.data?.id!==owner || place.data?.id!==location) throw new Problem(404,"Customer or region unavailable.");
  const row=existing.data;
  if (usage.count==null || (row && (row.owner_id!==owner||row.region!==location))) throw unavailable();
  return {
    updated:row?.updated_at ?? null, view:{
      type:"quota" as const, owner, region:location, limit:Number(row?.max_balancers ?? 0), used:usage.count,
      enabled:row?.platform_funded===true, revision:revision([owner,location,place.data,user.data,row,usage.count]),
      current:row ? "Regional quota" : "No quota on file",
      eligible:user.data.suspend!==true && place.data.is_active===true && place.data.status==="ok" &&
        Array.isArray(place.data.capabilities) && place.data.capabilities.includes("NodeBalancers"),
    },
  };
}

const conflict = () => new Problem(409,"Selection changed. Refresh the registry and review the current record.");
export async function submit(db:SupabaseClient, admin:string, value:Command) {
  const base = { p_admin:admin, p_reason:value.reason, p_funded:value.funded };
  if (value.type==="grant") {
    const {view,prior,instance}=await machine(db,value.vm,value.kind);
    if (view.revision!==value.revision || view.name!==value.confirm || (!value.enabled && !view.enabled)) throw conflict();
    if(value.enabled) {
      const user=await db.from("user_profiles").select("id,suspend").eq("id",view.owner).maybeSingle();
      ensureRead(user.error);
      if (user.data?.id!==view.owner || user.data.suspend===true) throw new Problem(409,"Account is unavailable or suspended.");
    }
    return db.rpc("admin_set_vm_network_allowance", {
      ...base,p_server:value.vm,p_owner:view.owner,p_name:view.name,p_region:view.region,p_instance:instance,
      p_kind:value.kind,p_expected:prior,p_enabled:value.enabled,p_config:value.config,
    });
  }
  const {view,updated}=await quota(db,value.owner,value.region);
  if (view.revision!==value.revision || value.limit<view.used || (value.limit>0&&!view.eligible) ||
    (value.limit===view.limit && view.enabled===value.funded)) throw conflict();
  return db.rpc("admin_set_load_balancer_quota",{
    ...base,p_owner:value.owner,p_region:value.region,p_expected:updated,p_limit:value.limit,
  });
}
