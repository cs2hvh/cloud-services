import { z } from 'zod';
import { adminRule, dedicated, firewallChange, firewallConfig, firewallDevice } from '@/lib/services/compute/providers/linode/firewall-actions';
import { allowance, check, context, list, owned, positive, raw, read, resourceName, NetworkError } from '@/lib/services/compute/providers/linode/network-registry';
import type { Context, Item, Plan, Raw } from '@/lib/services/compute/providers/linode/network-registry';
import { policySchema, portRanges, type Capabilities, type Command, type Policy, type PolicyInfo, type Revision, type Rule } from './policy';

const base = '/networking/firewalls';
const revision = z.object({ version: z.number().int().positive().safe(), updated: z.string(), policy: policySchema }).strict();
type Recovery = NonNullable<ReturnType<typeof adminRule>>;

export function capabilities(input: unknown): Capabilities {
  const config = input && typeof input === 'object' ? input as Raw : {};
  return {
    managementPort: adminRule(input)?.port ?? null,
    allowDisable: config.allow_disable === true,
    allowOpenInbound: config.allow_open_inbound === true,
    allowRestrictedOutbound: config.allow_restricted_outbound === true,
  };
}

export function savedPolicy(item: Item): Policy | null {
  if (item.meta.policy) return policySchema.safeParse(item.meta.policy).data ?? null;
  const old = firewallConfig.safeParse(item.meta.config);
  if (!old.success) return null;
  // Convert the older VM editor's single-port syntax without reading raw rule
  // lists from an account that may contain other customers' policies.
  return policySchema.safeParse({
    name: 'VM firewall', inbound_policy: 'DROP', outbound_policy: 'ACCEPT',
    inbound: old.data.inbound.map((r, n) => ({
      label: 'allow-' + (n + 1), action: 'ACCEPT', protocol: r.protocol, ports: String(r.port), networks: [r.network],
    })),
    outbound: old.data.outbound.map((r, n) => ({
      label: 'deny-' + (n + 1), action: 'DROP', protocol: r.protocol, ports: String(r.port), networks: [r.network],
    })),
  }).data ?? null;
}

export function historyOf(item: Item): Revision[] {
  const rows = z.array(revision).max(10).safeParse(item.meta.history ?? []);
  return rows.success ? rows.data : [];
}

export function summaryOf(item: Item): PolicyInfo {
  const policy = savedPolicy(item);
  return {
    key: item.id, revision: item.updated_at, state: item.state,
    name: policy?.name ?? 'VM firewall',
    version: typeof item.meta.version === 'number' ? item.meta.version : null,
    enabled: item.meta.enabled !== false,
    inbound: policy?.inbound.length ?? 0, outbound: policy?.outbound.length ?? 0,
    target: item.meta.type === 'linode_interface' ? 'Public interface' : 'VM',
  };
}

function toProvider(rule: Rule) {
  const ipv4 = rule.networks.filter(cidr => !cidr.includes(':'));
  const ipv6 = rule.networks.filter(cidr => cidr.includes(':'));
  return {
    label: rule.label,
    ...(rule.description && { description: rule.description }),
    action: rule.action, protocol: rule.protocol === 'SCTP' ? '132' : rule.protocol,
    ...(rule.ports && { ports: rule.ports }),
    addresses: { ...(ipv4.length && { ipv4 }), ...(ipv6.length && { ipv6 }) },
  };
}

// Rules are first-match. Never accept management exceptions or other
// customers' prefix lists from a browser. Keep recovery sources server-only.
export function compileRules(policy: Policy, grant: Raw) {
  const admin = adminRule(grant);
  check(admin, 'An operator must verify the management source and recovery path.');
  const flags = capabilities(grant);
  check(flags.allowOpenInbound || policy.inbound_policy === 'DROP', 'An open inbound default requires operator approval.');
  check(flags.allowRestrictedOutbound || policy.outbound_policy === 'ACCEPT', 'A restricted outbound default requires operator approval.');
  for (const rule of policy.outbound) {
    if (rule.action !== 'DROP') continue;
    check(rule.ports && ['TCP', 'UDP', 'SCTP', '6', '17', '132'].includes(rule.protocol) &&
      rule.networks.every(net => net.endsWith('/32') && net !== admin.network && !net.includes(':')) &&
      portRanges(rule.ports).every(([a,b]) => ![22, 53, 67, 68, 80, 123, 443, 546, 547, 3389, admin.port].some(n => a <= n && n <= b)),
    'Outbound drop rules require IPv4 /32 destinations and explicit nonessential ports.');
  }
  const recovery = {
    label: 'preserve-access', action: 'ACCEPT' as const, protocol: 'TCP',
    ports: String(admin.port), addresses: { ipv4: [admin.network] },
  };
  const exceptions = policy.outbound_policy === 'DROP' ? [
    { label: 'preserve-recovery', action: 'ACCEPT', protocol: 'ALL', addresses: recovery.addresses },
    { label: 'preserve-core-tcp', action: 'ACCEPT', protocol: 'TCP', ports: '53,80,443', addresses: { ipv4: ['0.0.0.0/0'], ipv6: ['::/0'] } },
    { label: 'preserve-core-udp', action: 'ACCEPT', protocol: 'UDP', ports: '53,67-68,123,546-547', addresses: { ipv4: ['0.0.0.0/0'], ipv6: ['::/0'] } },
  ] : [];
  return {
    inbound_policy: policy.inbound_policy, outbound_policy: policy.outbound_policy,
    inbound: [recovery, ...policy.inbound.map(toProvider)],
    outbound: [...exceptions, ...policy.outbound.map(toProvider)],
  };
}

function recoveryMatches(row: Raw | undefined, admin: Recovery) {
  const addresses = row?.addresses && raw(row.addresses);
  const sources = addresses && (addresses as Raw).ipv4;
  check(row?.action === 'ACCEPT' && ['TCP','6'].includes(String(row.protocol)) && row.ports === String(admin.port) &&
    Array.isArray(sources) && sources.length === 1 && sources[0] === admin.network,
    'The reserved management rule needs operator review.');
}

function assignment(item: Item) {
  const id = positive(Number(item.provider_ref));
  check(item.id && id && String(id) === item.provider_ref, 'The policy reference is invalid.');
  return id;
}

export async function inspect(ctx: Context, item?: Item, detached = false) {
  const id = item ? assignment(item) : null;
  const target = await firewallDevice(ctx, id);
  if (!item || !id) {
    check(!(await list(ctx.path + '/firewalls')).length, 'This server already has a policy. Ask support to review the assignment.');
    return target;
  }
  const live = await dedicated(ctx, item.id, id, target, detached, item.meta.enabled === false ? 'disabled' : 'enabled');
  check(item.meta.target === target.id && item.meta.type === target.type &&
    item.meta.version === live.version && item.meta.fingerprint === live.fingerprint,
  'The policy or its device changed outside the dashboard. Ask support to review it.');
  const admin = adminRule(ctx.grants.firewall);
  if (admin) {
    check(item.meta.management === admin.network && item.meta.port === admin.port, 'The management grant changed. Contact support.');
    recoveryMatches(live.recovery, admin);
  }
  return target;
}

// Only versions captured for this registry item can be restored. Reapply
// history as a fresh rule replacement under today's grant and recovery rule.
export async function firewallPlan(ctx: Context, key: string, cmd: Command): Promise<Plan> {
  const previous = cmd.action === 'create' ? undefined : owned(ctx, 'firewall', cmd);
  if (!previous) check(!ctx.items.some(i => i.kind === 'firewall'), 'This VM already has a firewall.');
  const id = previous ? assignment(previous) : null;
  const removing = cmd.action === 'delete';
  const grant = removing ? {} : allowance(ctx, 'firewall');
  const admin = adminRule(grant);
  check(removing || admin, 'Verify management and recovery access before editing.');
  const detached = cmd.action === 'restore';
  const target = await inspect(ctx, previous, detached);
  const enabled = previous?.meta.enabled !== false;
  check(removing || cmd.action === 'enable' || enabled, 'Enable this firewall before making changes.');
  if (cmd.action === 'disable' || cmd.action === 'enable') {
    check(cmd.action === 'disable' ? enabled && grant.allow_disable === true : !enabled,
      'Disabling protection requires approval. Refresh the current firewall status.');
  }

  // The pending registry reservation and VM lease are already held here.
  // Re-read policy membership and grant after the claim and before the one write.
  async function preflight() {
    try {
      const fresh = await context(ctx.db, ctx.server);
      check(fresh.vm.status === 'offline', 'The server is no longer stopped.');
      if (!removing) {
        const active = allowance(fresh, 'firewall');
        check(adminRule(active)?.network === admin?.network && adminRule(active)?.port === admin?.port &&
          JSON.stringify(capabilities(active)) === JSON.stringify(capabilities(grant)) &&
          (!detached || active.restore_revision === previous?.updated_at), 'The firewall allowance changed.');
      }
      const latest = await inspect(fresh, previous, detached);
      check(latest.type === target.type && latest.id === target.id, 'The public interface changed.');
    } catch {
      // No provider change has been sent, so release the pending reservation.
      throw new NetworkError(409, 'Could not reconfirm the assignment and access policy. Refresh before retrying.');
    }
  }

  if (cmd.action === 'restore' || cmd.action === 'reapply') {
    const plan = await firewallChange(ctx, key, cmd.action, undefined, cmd);
    return { ...plan, preflight };
  }

  if (removing && previous && id) {
    return {
      kind: 'firewall', method: 'DELETE', path: base + '/' + id, remove: true, previous, meta: previous.meta, preflight,
      async verify() {
        const assigned = await list(ctx.path + '/firewalls');
        const absent = await read(base + '/' + id).then(() => false, (e: { status?: number }) => e?.status === 404);
        check(absent && !assigned.some(obj => obj.id === id), 'Removal is unconfirmed.');
        return { reference: String(id) };
      },
    };
  }
  if ((cmd.action === 'disable' || cmd.action === 'enable') && previous && id) {
    const status = cmd.action === 'enable' ? 'enabled' : 'disabled';
    if (status === 'enabled') {
      const existing = savedPolicy(previous);
      check(existing, 'The saved rules require operator review.');
      compileRules(existing, grant);
    }
    return {
      kind: 'firewall', previous, method: 'PUT', path: base + '/' + id, body: { status }, preflight,
      meta: { ...previous.meta, enabled: status === 'enabled' },
      async verify(response) {
        const live = await dedicated(ctx, previous.id, id, target, false, status);
        check(response.id === id && response.status === status &&
          live.version === previous.meta.version && live.fingerprint === previous.meta.fingerprint,
          'The firewall status could not be verified.');
        recoveryMatches(live.recovery, admin!);
        return { reference: String(id) };
      },
    };
  }

  const history = previous ? historyOf(previous) : [];
  const policy = cmd.action === 'create' || cmd.action === 'update' ? cmd.policy
    : cmd.action === 'rollback' ? history.find(row => row.version === cmd.version)?.policy : null;
  check(policy && admin, 'This revision is unavailable. Refresh and choose a saved version.');
  const rules = compileRules(policy, grant);
  const current = previous && savedPolicy(previous);
  check(!previous || current, 'Unsupported policy format. Ask support to review the assignment.');
  check(!previous || JSON.stringify(current) !== JSON.stringify(policy), 'No rules have changed.');
  const meta = { policy, enabled: true, target: target.id, type: target.type, management: admin.network, port: admin.port };
  return {
    kind: 'firewall', previous, method: id ? 'PUT' : 'POST', preflight,
    path: id ? base + '/' + id + '/rules' : base,
    meta, body: id ? rules : {
      label: resourceName(key), tags: ['panel', 'owner:' + ctx.server.owner, 'vm-policy:' + key],
      devices: { [target.type === 'linode' ? 'linodes' : 'linode_interfaces']: [target.id] }, rules,
    },
    async verify(response) {
      const ref = id ?? positive(response.id);
      const live = await dedicated(ctx, previous?.id ?? key, ref, target);
      const result = id ? response : raw(response.rules);
      check(live.version === result.version && live.fingerprint === result.fingerprint,
        'The returned and active rule versions differ.');
      recoveryMatches(live.recovery, admin);
      if (previous && current) {
        check(live.version > positive(previous.meta.version) && live.fingerprint !== previous.meta.fingerprint,
          'The rule change was not confirmed by a new policy revision.');
        history.unshift({ version: positive(previous.meta.version), updated: previous.updated_at, policy: current });
      }
      return { reference: String(ref), meta: { ...meta, version: live.version, fingerprint: live.fingerprint, history: history.slice(0, 10) } };
    },
  };
}
