import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { LinodeClient } from "@/lib/services/linode/client";

// Service-role only. An operator grants one included slot per server/owner/kind,
// after confirming provider entitlements, downstream cost coverage, and all
// deletion/migration interlocks. No row or included=false means disabled.
// - vlan: {group: UUID} shared only across this customer's same-region servers.
// - vpc: one /24 per customer/region, optional link on each included VM.
//   {} uses the provider default. For a dedicated VPC interface policy see
//   docs/compute/VPC-FIREWALL.md. Never provide a firewall exemption.
// - private_ipv4, public_ipv4, upgrade: {}. Public addresses require upstream quota.
// - lb_node: {balancer: number, listener: number, port: number, binding: UUID}.
//   Approve an existing customer listener with backend port 80, 443, 8080 or 8443.
//   Its pool must carry owner:<owner UUID> and vm-pool:<binding UUID>.
// - firewall: {management: "trusted IPv4/32", port: number, recovery_verified: true}.
//   Verify out-of-band recovery access and the customer's management source and port first.
// Pending/review rows are not replayed automatically. Resolve only after checking
// the VM/region, tags or unique generated label, provider attachments and audit
// history. Preserve IDs and original metadata if restoring the previous state.

export const product = z.enum(["vpc", "vpc_link", "vlan", "private_ipv4", "public_ipv4", "lb_node", "firewall", "upgrade"]);
// VM commands use product. Extra address products have their own command
// schema and must never fall through to generic IPv4 deletion.
export const addressProducts = z.enum(["reserved_ipv4", "ipv6_range", "ipv4_share"]);
const registryProduct = z.union([product, addressProducts]);
export type Product = z.infer<typeof registryProduct>;
export type Raw = Record<string, unknown>;
export type Machine = { id: number; name: string; owner: string; instance: number; region: string; ip: string; status: string };
export type Item = {
  id: string; kind: Product; server_id: number; instance_id: number; region: string; owner_id: string;
  provider_ref: string | null; meta: Raw; state: "pending" | "active" | "review"; updated_at: string;
};
export type Context = {
  db: SupabaseClient; server: Machine; vm: Raw; path: string;
  items: Item[]; grants: Partial<Record<Product, Raw>>;
};
export type Plan = {
  kind: Product; previous?: Item; remove?: boolean; meta: Raw;
  method: "POST" | "PUT" | "DELETE"; path: string; body?: Raw;
  preflight?: () => Promise<void>;
  verify: (response: Raw) => Promise<{ reference: string; meta?: Raw }>;
};

export class NetworkError extends Error {
  constructor(public status: number, message: string, public uncertain = false) { super(message); }
}
export function check(value: unknown, message: string): asserts value {
  if (!value) throw new NetworkError(409, message);
}
export function raw(value: unknown): Raw {
  check(typeof value === "object" && value !== null && !Array.isArray(value), "Invalid provider record.");
  return value as Raw;
}
export function objects(value: unknown): Raw[] {
  check(Array.isArray(value), "Incomplete provider inventory.");
  return value.map(raw);
}
export function positive(value: unknown) {
  check(typeof value === "number" && Number.isSafeInteger(value) && value > 0, "Invalid resource reference.");
  return value;
}

export function read(path: string) {
  return LinodeClient.request<Raw>("GET", path, undefined, { retry: false, timeout: 7500 });
}

export async function list(path: string) {
  const page = await read(path + "?page_size=500");
  const rows = objects(page.data);
  check(page.page === 1 && (page.pages === 1 || (page.pages === 0 && !rows.length)) && page.results === rows.length,
    "Could not verify the complete resource list.");
  return rows;
}

export const registry = "compute_vm_network_resources";
export async function context(db: SupabaseClient, server: Machine): Promise<Context> {
  const path = "/linode/instances/" + server.instance;
  const [vm, resources, allowances] = await Promise.all([
    read(path),
    db.from(registry).select("*").eq("server_id", server.id).neq("state", "removed"),
    db.from("compute_vm_network_allowances").select("kind,config")
      .eq("server_id", server.id).eq("owner_id", server.owner).eq("included", true),
  ]);
  if (resources.error || !resources.data || allowances.error || !allowances.data) {
    throw new NetworkError(503, "Network management is not configured or is temporarily unavailable.");
  }
  check(vm.id === server.instance && vm.region === server.region &&
    Array.isArray(vm.tags) && vm.tags.includes("panel") && vm.tags.includes("owner:" + server.owner) &&
    vm.tags.every(tag => typeof tag === "string" && (!/^owner:/i.test(tag) || tag === "owner:" + server.owner)),
  "Server ownership could not be confirmed. Contact support.");
  const items = resources.data as Item[];
  check(items.every(item => item.owner_id === server.owner && item.instance_id === server.instance &&
    item.region === server.region && item.server_id === server.id), "The network inventory needs operator review.");
  const grants: Context["grants"] = {};
  for (const grant of allowances.data) {
    if (registryProduct.safeParse(grant.kind).success) grants[grant.kind as Product] = raw(grant.config);
  }
  return { db, vm, path, server, items, grants };
}

export function owned(ctx: Context, kind: Product, row: { key: string; revision: string }) {
  const item = ctx.items.find(item => item.id === row.key && item.kind === kind && item.state === "active");
  check(item && item.updated_at === row.revision && item.provider_ref, "The resource changed. Refresh before retrying.");
  return item;
}

export function allowance(ctx: Context, kind: Product) {
  const config = ctx.grants[kind === "vpc_link" ? "vpc" : kind];
  check(config, "This option is not included for the selected VM.");
  return config;
}

export function uniqueKey() { return randomUUID(); }
export function resourceName(key: string) { return "vm-" + key.replaceAll("-", "").slice(0, 26); }

// Reserve before the single, non-retried mutation. An ambiguous response or a
// failed final DB write deliberately keeps both inventory and deletion blocked.
export async function execute(ctx: Context, key: string, action: string, plan: Plan) {
  const { server, db } = ctx;
  const previous = plan.previous;
  const common = { action, updated_at: new Date().toISOString(), state: "pending" };
  const claim = previous
    ? await db.from(registry).update(common).eq("id", previous.id).eq("state", "active")
        .eq("owner_id", server.owner).eq("server_id", server.id).eq("updated_at", previous.updated_at).select("id").single()
    : await db.from(registry).insert({
        ...common, id: key, server_id: server.id, owner_id: server.owner, instance_id: server.instance,
        region: server.region, kind: plan.kind, meta: plan.meta,
      }).select("id").single();
  const id = previous?.id ?? key;
  check(!claim.error && claim.data?.id === id, "Could not reserve this network change. Refresh the inventory.");

  async function mark(state: string, patch: Raw = {}) {
    const result = await db.from(registry).update({ ...patch, state, updated_at: new Date().toISOString() })
      .eq("id", id).eq("state", "pending").eq("action", action).select("id").single();
    if (result.error || result.data?.id !== id) throw new Error("Failed to persist network change");
  }

  let replied = false;
  let observed: string | null = null;
  try {
    await plan.preflight?.();
    const response = await LinodeClient.request<Raw>(plan.method, plan.path, plan.body, { retry: false, timeout: 25_000 });
    replied = true;
    // Keep a recovery reference if assignment verification fails. Never keep
    // an unprojected provider response or authorize mutations from this hint.
    if (!previous && Number.isSafeInteger(response?.id)) observed = String(response.id);
    if (!previous && plan.kind.endsWith("ipv4") && typeof response?.address === "string" &&
      /^\d{1,3}(?:\.\d{1,3}){3}$/.test(response.address)) observed = response.address;
    const result = await plan.verify(response);
    await mark(plan.remove ? "removed" : "active", {
      provider_ref: result.reference, meta: result.meta ?? plan.meta,
      ...(previous && previous.kind !== plan.kind && { kind: plan.kind }),
    });
  } catch (e) {
    const status = (e as { status?: number })?.status;
    if (!replied && status && [400, 401, 403, 404, 409, 422, 429].includes(status)) {
      await mark(previous ? "active" : "removed");
      if (status === 400 && plan.kind === "public_ipv4" && plan.method === "POST" &&
          /technical justification/i.test(String((e as { message?: string }).message))) {
        throw new NetworkError(409, "Additional public IPv4 addresses require prior approval. Contact support with your use case.");
      }
      if (plan.kind === "vpc_link" && e instanceof NetworkError) throw e;
      if (status === 400 && plan.kind === "vpc_link" && plan.method === "POST" &&
          /no default firewall/i.test(String((e as { message?: string }).message))) {
        throw new NetworkError(409, "A firewall is required for this VPC interface. Contact support to configure a default firewall or a dedicated policy for this VM.");
      }
      throw new NetworkError(409, "This change was declined. Verify eligibility and current assignments.");
    }
    await mark("review", observed ? { provider_ref: observed } : {}).catch(() => undefined);
    throw new NetworkError(503, "Change not confirmed. Operator review is required before retrying.", true);
  }
}
