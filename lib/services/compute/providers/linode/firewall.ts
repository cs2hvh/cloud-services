import { isIP } from "node:net";
import { z } from "zod";
import { LinodeClient } from "@/lib/services/linode/client";

// The shared account has no durable customer-to-firewall binding. Rule updates
// replace the whole policy without a device-membership precondition. Even a
// dedicated attachment at read time cannot authorize a later write.
const id = z.number().int().positive();
const entity = z.object({
  id, type: z.string(), parent_entity: z.object({ id, type: z.string() }).nullish(),
});
const policy = z.object({
  id,
  tags: z.array(z.string()).nullish(),
  status: z.string(),
  entities: z.array(entity).nullish(),
  rules: z.object({
    effective_rule_count: z.number().int().nonnegative().nullish(),
    inbound_policy: z.string().nullish(), outbound_policy: z.string().nullish(),
    inbound: z.array(z.unknown()).nullish(), outbound: z.array(z.unknown()).nullish(),
    version: id.nullish(),
  }),
});
const page = z.object({ page: z.literal(1), pages: z.number().int().min(0).max(1), results: z.number().int().nonnegative() });
const devices = page.extend({ data: z.array(z.object({ entity })) });
const defaults = z.object({ default_firewall_ids: z.object({
  linode: id.nullable(), nodebalancer: id.nullable(), public_interface: id.nullable(), vpc_interface: id.nullable(),
}).catchall(id.nullable()) });
const rule = z.object({
  action: z.enum(["ACCEPT", "DROP"]),
  protocol: z.string().regex(/^(TCP|UDP|ICMP|IPENCAP|SCTP|ALL|0|[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])$/),
  ports: z.string().max(256).regex(/^(?:\d{1,5}(?:-\d{1,5})?(?:, ?\d{1,5}(?:-\d{1,5})?)*)?$/).nullish(),
  addresses: z.object({ ipv4: z.array(z.string()).optional(), ipv6: z.array(z.string()).optional() }),
});
type Entity = z.infer<typeof entity>;
type Policy = z.infer<typeof policy>;

function action(value: unknown) {
  return value === "DROP" ? "Drop" : value === "ACCEPT" ? "Allow" : "Unreported";
}

// Expose only address-family scope, never literal customer networks, prefix
// list names, labels, shared rule-set identifiers or descriptions.
function scope(family: 4 | 6, addresses: string[] = []) {
  if (!addresses.length) return null;
  if (addresses.includes(family === 4 ? "0.0.0.0/0" : "::/0")) return "All IPv" + family;
  const ranges = addresses.filter(address => isIP(address.split("/")[0]) === family).length;
  const parts = [];
  if (ranges) parts.push(`${ranges} IPv${family} range${ranges === 1 ? "" : "s"}`);
  if (ranges !== addresses.length) parts.push(`IPv${family} references`);
  return parts.join(", ");
}

function ruleDetails(value: unknown) {
  if (z.object({ ruleset: id }).safeParse(value).success) return { kind: "reference" as const };
  const parsed = rule.safeParse(value);
  if (!parsed.success) return { kind: "unavailable" as const };
  const { action: effect, protocol, ports, addresses } = parsed.data;
  const hasPorts = ["TCP", "UDP", "SCTP", "6", "17", "132"].includes(protocol);
  return {
    kind: "rule" as const, action: action(effect), protocol,
    ports: hasPorts ? ports || "All" : "—",
    scope: [scope(4, addresses.ipv4), scope(6, addresses.ipv6)].filter(Boolean).join(" · ") || "Unreported",
  };
}

function belongsTo(target: Entity, instance: number) {
  return (target.type === "linode" && target.id === instance && target.parent_entity == null)
    || (target.type === "linode_interface" && target.parent_entity?.type === "linode" && target.parent_entity.id === instance);
}

function read(path: string) {
  return LinodeClient.request<unknown>("GET", path, undefined, { timeout: 5000, retry: false });
}

async function checkScope(firewall: Policy, instance: number, owner: string, defaultIds: number[] | null, verified: boolean) {
  if (!defaultIds) return "unverified" as const;
  if (defaultIds.includes(firewall.id)) return "default" as const;
  const attached = firewall.entities;
  if (!attached?.length || !verified) return "unverified" as const;
  if (!attached.every(item => belongsTo(item, instance))) return "shared" as const;
  // Only inspect policies explicitly marked for this customer. Labels alone,
  // server tags alone, or ownership of one attached VM are insufficient.
  if (!firewall.tags?.includes("owner:" + owner) ||
      firewall.tags.some(tag => /^owner:/i.test(tag) && tag !== "owner:" + owner)) return "managed" as const;

  // Verify the complete device list independently, including interface parents.
  const response = await read(`/networking/firewalls/${firewall.id}/devices?page_size=500`).catch(() => null);
  const parsed = devices.safeParse(response);
  if (!parsed.success || parsed.data.results !== parsed.data.data.length || !parsed.data.results) return "unverified" as const;
  const actual = parsed.data.data.map(row => row.entity);
  if (!actual.every(item => belongsTo(item, instance))) return "shared" as const;
  if (attached.length !== actual.length || !attached.every(a => actual.some(b => a.type === b.type && a.id === b.id))) {
    return "unverified" as const;
  }
  return "dedicated" as const;
}

export async function readFirewalls(instance: number, owner: string) {
  const base = `/linode/instances/${instance}`;
  const vm = z.object({ id, tags: z.array(z.string()).nullish() }).parse(await read(base));
  const marker = "owner:" + owner;
  if (vm.id !== instance || vm.tags?.some(tag => /^owner:/i.test(tag) && tag !== marker)) {
    throw new Error("Unconfirmed server identity");
  }
  const list = page.extend({ data: z.array(policy) }).parse(await read(base + "/firewalls?page_size=500"));
  if (list.results !== list.data.length || list.data.some(item =>
    item.entities?.length && !item.entities.some(target => belongsTo(target, instance))
  )) throw new Error("Unconfirmed firewall assignment");

  const settings = list.data.length ? defaults.safeParse(await read("/networking/firewalls/settings").catch(() => null)) : null;
  const defaultIds = settings?.success
    ? Object.values(settings.data.default_firewall_ids).filter((n): n is number => n !== null) : null;
  return Promise.all(list.data.map(async firewall => {
    const scope = await checkScope(firewall, instance, owner, defaultIds, vm.tags?.includes(marker) === true);
    const { rules, status } = firewall;
    return {
      scope,
      status: status === "enabled" ? "Enabled" : status === "disabled" ? "Disabled" : "Unreported",
      inbound: action(rules.inbound_policy), outbound: action(rules.outbound_policy),
      ruleCount: rules.effective_rule_count ?? null,
      details: scope === "dedicated" ? {
        version: rules.version ?? null,
        inbound: rules.inbound?.map(ruleDetails) ?? null,
        outbound: rules.outbound?.map(ruleDetails) ?? null,
      } : null,
    };
  }));
}

export type FirewallSummary = Awaited<ReturnType<typeof readFirewalls>>[number];
