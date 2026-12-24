import { z } from "zod";
import { allowance, check, list, objects, owned, positive, raw, read, resourceName } from "./network-registry";
import type { Context, Plan, Raw } from "./network-registry";

const port = z.number().int().min(1).max(65535);
const source = z.string().trim().regex(/^\d+\.\d+\.\d+\.\d+\/(?:[1-9]|[12]\d|3[0-2])$/)
  .refine(value => z.string().ip({ version: "v4" }).safeParse(value.split("/")[0]).success, "Invalid source");
const management = z.object({
  management: source.refine(value => value.endsWith("/32") && !value.startsWith("0.")),
  port, recovery_verified: z.literal(true),
});
const rule = z.object({
  protocol: z.enum(["TCP", "UDP"]), port,
  network: z.union([source, z.literal("0.0.0.0/0")]),
}).strict();
export const firewallConfig = z.object({
  inbound: z.array(rule).max(16),
  outbound: z.array(rule).max(16),
}).strict();

type Config = z.infer<typeof firewallConfig>;
export function adminRule(input: unknown) {
  const value = management.safeParse(input);
  return value.success ? { network: value.data.management, port: value.data.port } : null;
}

export function policyRules(config: Config, admin: { port: number; network: string }) {
  // The management allow rule stays first. Outbound exceptions cannot be
  // blanket drops, deny the recovery host or block core services.
  for (const item of config.outbound) {
    check(item.network.endsWith("/32") && item.network !== admin.network &&
      ![admin.port, 22, 53, 67, 68, 80, 123, 443, 3389].includes(item.port),
    "Outbound blocks require one other host (/32) and a nonessential port.");
  }
  const entry = (r: z.infer<typeof rule>, label: string, action: "ACCEPT" | "DROP") => ({
    action, protocol: r.protocol, ports: String(r.port), addresses: { ipv4: [r.network] }, label,
  });
  return {
    inbound_policy: "DROP", outbound_policy: "ACCEPT",
    inbound: [
      entry({ ...admin, protocol: "TCP" }, "preserve-access", "ACCEPT"),
      ...config.inbound.map((r, i) => entry(r, "allow-" + (i + 1), "ACCEPT")),
    ],
    outbound: config.outbound.map((r, i) => entry(r, "deny-" + (i + 1), "DROP")),
  };
}

export async function firewallDevice(ctx: Context, expected: number | null) {
  if (ctx.vm.interface_generation === "legacy_config") {
    const configs = await list(ctx.path + "/configs");
    check(configs.length === 1, "This VM has multiple or missing boot profiles.");
    const configured = objects(configs[0].interfaces);
    check(configured.length <= 1 && configured.every(i => i.purpose === "public"),
      "Boot profiles with private interfaces require operator configuration.");
    return { id: ctx.server.instance, type: "linode" };
  }
  check(ctx.vm.interface_generation === "linode", "Unsupported interface model.");
  const interfaces = objects((await read(ctx.path + "/interfaces")).interfaces);
  const external = interfaces.filter(i => i.public && !i.vlan && !i.vpc && !i.rdma_vpc);
  check(external.length === 1 && interfaces.length === 1, "A single public interface is required.");
  check((external[0].firewall_id ?? null) === expected, "This interface already has another policy or the assignment changed.");
  return { id: positive(external[0].id), type: "linode_interface" };
}

function matchDevice(entry: Raw, target: { id: number; type: string }, instance: number) {
  if (entry.type !== target.type || entry.id !== target.id) return false;
  if (target.type === "linode") return !entry.parent_entity;
  const parent = raw(entry.parent_entity);
  return parent.type === "linode" && parent.id === instance;
}

export async function dedicated(ctx: Context, key: string, firewallId: number, target: { id: number; type: string },
  detached = false, expectedStatus: "enabled" | "disabled" = "enabled") {
  const base = "/networking/firewalls/" + firewallId;
  const [attached, settings, policy, devices] = await Promise.all([
    list(ctx.path + "/firewalls"), read("/networking/firewalls/settings"), read(base), list(base + "/devices"),
  ]);
  const defaults = raw(settings.default_firewall_ids);
  check(["linode", "nodebalancer", "public_interface", "vpc_interface"].every(name =>
    defaults[name] === null || typeof defaults[name] === "number") && !Object.values(defaults).includes(firewallId),
    "Default policies cannot be changed.");
  const tags = ["panel", "owner:" + ctx.server.owner, "vm-policy:" + key];
  check(policy.id === firewallId && policy.label === resourceName(key) && policy.status === expectedStatus &&
    Array.isArray(policy.tags) && policy.tags.length === tags.length && tags.every(tag => (policy.tags as unknown[]).includes(tag)),
    "This firewall is no longer exclusively managed by this VM.");
  if (detached) {
    check(!attached.length && !devices.length && !objects(policy.entities).length,
      "Restoring the assignment requires an empty VM firewall list and an unattached policy.");
  } else {
    const bindings = objects(attached[0]?.entities);
    const entities = policy.entities == null ? bindings : objects(policy.entities);
    check(attached.length === 1 && attached[0].id === firewallId && bindings.length === 1 && devices.length === 1 &&
      entities.length === 1 && [bindings[0], entities[0], raw(devices[0].entity)].every(row => matchDevice(row, target, ctx.server.instance)),
      "Only a dedicated, single-device firewall can be changed.");
  }
  const rules = raw(policy.rules);
  check(typeof rules.fingerprint === "string" && rules.fingerprint.length > 0 &&
    objects(rules.inbound).every(r => !r.ruleset) && objects(rules.outbound).every(r => !r.ruleset),
    "This firewall contains unsupported rules or has no confirmed version.");
  return { version: positive(rules.version), fingerprint: rules.fingerprint, recovery: objects(rules.inbound)[0] };
}

export async function firewallChange(ctx: Context, key: string, action: "create" | "update" | "delete" | "reapply" | "restore",
  config?: Config, selection?: { key: string; revision: string }): Promise<Plan> {
  const previous = selection ? owned(ctx, "firewall", selection) : undefined;
  const id = previous ? positive(Number(previous.provider_ref)) : null;
  // Restoring an orphaned assignment is a single-use operator-approved
  // exception. Never let a caller choose a policy ID or displace another policy.
  if (action === "restore") {
    check(previous && ctx.vm.interface_generation === "legacy_config" && ctx.server.status === "stopped" &&
      ctx.vm.status === "offline" && allowance(ctx,"firewall").restore_revision === previous.updated_at,
      "Assignment recovery needs operator approval for this exact firewall revision.");
  }
  check(action !== "update" || !previous?.meta.policy,
    "Use the firewall editor to preserve advanced rules and version history.");
  const target = await firewallDevice(ctx, id);
  const base = "/networking/firewalls";
  const removing = action === "delete";
  const admin = removing ? null : adminRule(allowance(ctx, "firewall"));
  check(removing || (admin && (config || action === "reapply" || action === "restore")), "A verified management /32 and recovery path are required.");
  const rules = admin && config ? policyRules(config, admin) : null;
  if (previous && id) {
    const current = await dedicated(ctx, previous.id, id, target, action === "restore");
    check(previous.meta.version === current.version && previous.meta.fingerprint === current.fingerprint &&
      previous.meta.target === target.id && previous.meta.type === target.type, "The policy changed outside this VM. Contact support.");
    if (removing) return {
      kind: "firewall", previous, remove: true, method: "DELETE", path: base + "/" + id, meta: previous.meta,
      async verify() {
        const attached = await list(ctx.path + "/firewalls");
        check(!attached.some(fw => fw.id === id), "Policy removal is not confirmed.");
        return { reference: String(id) };
      },
    };
    check(previous.meta.management === admin?.network && previous.meta.port === admin?.port,
      "A management access change requires operator review.");
    if (action === "reapply" || action === "restore") {
      const rule = current.recovery;
      const sources = rule?.addresses && raw(rule.addresses).ipv4;
      check(admin && rule?.action === "ACCEPT" && rule.protocol === "TCP" && rule.ports === String(admin.port) &&
        Array.isArray(sources) && sources.length === 1 && sources[0] === admin.network,
      "The mandatory management access rule could not be verified.");
      if (action === "restore") {
        return {
          kind: "firewall", previous, method: "PUT", path: ctx.path + "/firewalls",
          body: { firewall_ids: [id] }, meta: previous.meta,
          async preflight() {
            const snapshot = await dedicated(ctx, previous.id, id, target, true);
            check(snapshot.version === current.version && snapshot.fingerprint === current.fingerprint,
              "Firewall changed during review.");
          },
          async verify() {
            const snapshot = await dedicated(ctx, previous.id, id, target);
            check(snapshot.version === current.version && snapshot.fingerprint === current.fingerprint,
              "The restored policy could not be confirmed.");
            return { reference: String(id) };
          },
        };
      }
      return {
        kind: "firewall", previous, method: "POST", path: ctx.path + "/firewalls/apply",
        body: {}, meta: previous.meta,
        async verify() {
          // The provider acknowledges submission only. Firewall application
          // itself is asynchronous and must be checked in activity.
          const snapshot = await dedicated(ctx, previous.id, id, target);
          check(snapshot.version === current.version && snapshot.fingerprint === current.fingerprint,
            "The assigned policy changed during submission.");
          return { reference: String(id) };
        },
      };
    }
  } else {
    check(action === "create" && !(await list(ctx.path + "/firewalls")).length,
      "An existing firewall must be managed by its current owner.");
  }

  const meta = { target: target.id, type: target.type, config, management: admin?.network, port: admin?.port };
  return {
    kind: "firewall", previous, meta, method: id ? "PUT" : "POST",
    path: id ? base + "/" + id + "/rules" : base,
    body: id ? rules! : {
      label: resourceName(key), tags: ["panel", "owner:" + ctx.server.owner, "vm-policy:" + key],
      devices: { [target.type === "linode" ? "linodes" : "linode_interfaces"]: [target.id] }, rules,
    },
    async verify(response) {
      const firewall = id ?? positive(response.id);
      const live = await dedicated(ctx, previous?.id ?? key, firewall, target);
      const returned = id ? response : raw(response.rules);
      check(live.version === returned.version && live.fingerprint === returned.fingerprint,
        "The applied rules could not be confirmed.");
      return { reference: String(firewall), meta: { ...meta, version: live.version, fingerprint: live.fingerprint } };
    },
  };
}
