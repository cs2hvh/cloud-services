import { isIPv4 } from "node:net";
import type { SupabaseClient } from "@supabase/supabase-js";
import { check, columns, id, LBError, registry, safeRow, summary, table, type RecordRow, type Raw } from "./model";
import { read, snapshot } from "./provider";
import type { Candidate, Detail, Inventory } from "./schema";

export type Context = { db: SupabaseClient; owner: string };
type PageQuery = (start: number, end: number) => PromiseLike<{ data: unknown; error: unknown }>;
async function all<T>(get: PageQuery) {
  const rows: T[] = [];
  for (let start = 0; ; start += 500) {
    const { data, error } = await get(start, start + 499);
    if (error || !Array.isArray(data)) throw new LBError(503, "Inventory temporarily unavailable.");
    rows.push(...data);
    if (data.length < 500) return rows;
  }
}

export async function load({db, owner}: Context, uuid: string) {
  const {data, error} = await db.from(table).select(columns).eq("owner_id",owner).eq("id",uuid)
    .in("state",["pending","review","active"]).maybeSingle();
  if (error) throw new LBError(503, "Inventory temporarily unavailable.");
  if (!data || data.id !== uuid || data.owner_id !== owner) throw new LBError(404, "Load balancer not found.");
  return safeRow(data, owner);
}

export async function inventory({db, owner}: Context): Promise<Inventory> {
  const [rows, grants] = await Promise.all([
    all<unknown>((a,b) => db.from(table).select(columns).eq("owner_id",owner)
      .in("state",["pending","active","review"]).order("created_at",{ascending:false}).order("id").range(a,b)),
    all<{ region:string; max_balancers:number }>((a,b) => db.from("compute_load_balancer_allowances")
      .select("region,max_balancers").eq("owner_id",owner).eq("platform_funded",true).order("region").range(a,b)),
  ]);
  const items = rows.map(row => summary(safeRow(row,owner)));
  return {
    items,
    allowances: grants.map(({region, max_balancers}) => {
      const used = items.filter(item => item.region === region).length;
      return { region, max_balancers, used, available: Math.max(0,max_balancers-used) };
    }),
  };
}

type Machine = Candidate & { linode_id: number; owner_id: string; location: string; provider: string };
type Binding = {
  kind: string; state: string; server_id: number; instance_id: number; provider_ref: string | null;
  meta: string | null; owner_id: string; region: string;
};
export type Target = Machine & { address: string };

// The server's own managed private address is the only accepted endpoint.
// No caller-supplied addresses, cross-region machines or legacy pool grants.
export async function targets({db,owner}: Context, row: RecordRow): Promise<Target[]> {
  const [machines, resources] = await Promise.all([
    all<Machine>((a,b) => db.from("servers").select("id,name,status,linode_id,owner_id,location,provider")
      .eq("owner_id",owner).eq("provider","linode").eq("location",row.region).is("billing_end",null)
      .is("customer_delete_started_at",null).in("status",["running","stopped"]).order("id").range(a,b)),
    all<Binding>((a,b) => db.from(registry).select("kind,state,server_id,instance_id,provider_ref,owner_id,region,meta:meta->managed_lb_id")
      .eq("owner_id",owner).eq("region",row.region).in("kind",["lb_node","private_ipv4"]).neq("state","removed")
      .order("id").range(a,b)),
  ]);
  const current = row.inventory.listeners.flatMap(c => c.nodes);
  const out: Target[] = [];
  for (const vm of machines) {
    if (vm.owner_id !== owner || vm.location !== row.region || vm.provider !== "linode" || !vm.linode_id ||
        !["running","stopped"].includes(vm.status)) continue;
    const bindings = resources.filter(r => r.server_id === vm.id);
    if (bindings.some(b => b.owner_id !== owner || b.region !== row.region || b.state !== "active" || b.instance_id !== vm.linode_id)) continue;
    const address = bindings.find(r => r.kind === "private_ipv4")?.provider_ref;
    if (!address || !isIPv4(address) || !address.startsWith("192.168.")) continue;
    const binding = bindings.find(r => r.kind === "lb_node");
    const linked = current.filter(n => n.server_id === vm.id);
    if (binding && (binding.meta !== row.id || binding.provider_ref !== String(row.provider_id))) continue;
    if (!!linked.length !== !!binding || linked.some(n => n.address !== address || n.instance_id !== vm.linode_id)) continue;
    out.push({ ...vm, address });
  }
  return out;
}

export async function verifyTarget(server: Target) {
  const path = "/linode/instances/" + id(server.linode_id);
  const [vm, ips] = await Promise.all([read(path), read(path + "/ips")]);
  const tag = "owner:" + server.owner_id;
  check(vm.id === server.linode_id && vm.region === server.location && Array.isArray(vm.tags) &&
    vm.tags.includes("panel") && vm.tags.includes(tag) && vm.tags.every(t => typeof t === "string" && (!/^owner:/i.test(t) || t === tag)) &&
    Array.isArray(vm.ipv4) && vm.ipv4.includes(server.address), "Cannot verify VM ownership or its private address.");
  const ipv4 = ips.ipv4 as Raw | undefined;
  const assigned = ipv4?.private;
  check(Array.isArray(assigned) && assigned.some(ip => ip?.address === server.address &&
    ip.type === "ipv4" && ip.linode_id === server.linode_id && ip.public === false &&
    !ip.shared && !ip.reserved && !ip.vpc_nat_1_1 && !ip.interface_id) &&
    ![ipv4?.shared, ipv4?.reserved].some(list => Array.isArray(list) && list.some(i => i?.address === server.address)),
  "This VM no longer has a verified private IPv4 address.");
}

export async function detail(ctx: Context, row: RecordRow): Promise<Detail> {
  const balancer = summary(row);
  if (row.state !== "active") return { balancer, listeners: [], frontend: null, candidates: [], observed_at: null };
  const [live, vms] = await Promise.all([snapshot(row),targets(ctx,row)]);
  for (const listener of live.listeners) {
    for (const backend of listener.backends) {
      const vm = vms.find(v => v.id === backend.server_id);
      check(vm, "This backend’s VM assignment needs operator review.");
      backend.name = vm.name;
    }
  }
  return {
    ...live, balancer, observed_at: new Date().toISOString(),
    candidates: vms.map(({id,name,status}) => ({id,name,status})),
  };
}
