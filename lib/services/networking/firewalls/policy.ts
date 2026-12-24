import { z } from 'zod';

export const protocols = ['TCP', 'UDP', 'ICMP', 'IPENCAP', 'SCTP', 'ALL'] as const;
export const hasPorts = (value: string) => ['TCP', 'UDP', 'SCTP', '6', '17', '132'].includes(value);
const action = z.enum(['ACCEPT', 'DROP']);
const id = z.number().int().positive().safe();
const text = z.string().trim().min(3).max(32).regex(/^[a-zA-Z0-9][a-zA-Z0-9 ._-]*$/);

function validCidr(value: string) {
  const [ip, width, ...more] = value.split('/');
  if (more.length || ip.includes('%') || !/^(0|[1-9]\d{0,2})$/.test(width ?? '')) return false;
  const family = ip.includes(':') ? 'v6' : 'v4';
  return z.string().ip({ version: family }).safeParse(ip).success && Number(width) <= (family === 'v6' ? 128 : 32);
}

export function portRanges(ports: string) {
  return ports.split(',').map(entry => {
    const [a,b] = entry.trim().split('-').map(Number);
    return [a,b ?? a] as const;
  });
}

export function validPorts(ports: string) {
  if (!ports) return true;
  if (!/^[1-9]\d{0,4}(-[1-9]\d{0,4})?(, ?[1-9]\d{0,4}(-[1-9]\d{0,4})?)*$/.test(ports)) return false;
  const parts = ports.split(/[-,]/);
  return parts.length <= 15 && parts.every(v => Number(v) <= 65535) &&
    ports.split(',').every(range => {
      const [first,last] = range.split('-').map(Number);
      return !last || first < last;
    });
}

const protocol = z.union([z.enum(protocols), z.string().regex(/^(0|[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])$/)]);
const fwRule = z.object({
  label: text, action, protocol,
  ports: z.string().trim().max(120).refine(validPorts, 'Use valid port ranges with up to 15 endpoints.'),
  networks: z.array(z.string().trim().max(55).refine(validCidr, 'Enter an IPv4 or IPv6 CIDR network.')).min(1).max(255),
  description: z.string().trim().max(100).optional(),
}).strict().superRefine((rule, ctx) => {
  if (!hasPorts(rule.protocol) && rule.ports) {
    ctx.addIssue({ code: 'custom', path: ['ports'], message: 'This protocol does not use ports.' });
  }
  if (new Set(rule.networks).size !== rule.networks.length) {
    ctx.addIssue({ code: 'custom', path: ['networks'], message: 'Remove duplicate CIDRs from this rule.' });
  }
});

export const policySchema = z.object({
  name: text,
  inbound_policy: action,
  outbound_policy: action,
  inbound: z.array(fwRule).max(24),
  outbound: z.array(fwRule).max(24),
}).strict().superRefine((policy, ctx) => {
  const rules = [...policy.inbound, ...policy.outbound];
  if (rules.length + protectedCount(policy) > 25) {
    ctx.addIssue({ code: 'custom', message: 'Up to 25 rules including protected rules are supported.' });
  }
  const labels = new Set<string>();
  for (const item of rules) {
    const key = item.label.toLowerCase();
    if (labels.has(key) || key.startsWith('preserve-')) {
      ctx.addIssue({ code: 'custom', message: 'Use unique rule names. The preserve- prefix is reserved.' });
      break;
    }
    labels.add(key);
  }
});
export type Policy = z.infer<typeof policySchema>;
export type Rule = Policy['inbound'][number];

export function protectedCount(policy: Pick<Policy, 'outbound_policy'>) {
  return policy.outbound_policy === 'DROP' ? 4 : 1;
}

const confirm = { name: z.string().min(1).max(128), acknowledged: z.literal(true) };
const existing = { ...confirm, key: z.string().uuid(), revision: z.string().min(1).max(64) };
export const firewallCommand = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), ...confirm, policy: policySchema }).strict(),
  z.object({ action: z.literal('update'), ...existing, policy: policySchema }).strict(),
  z.object({ action: z.literal('rollback'), ...existing, version: id }).strict(),
  z.object({ action: z.literal('enable'), ...existing }).strict(),
  z.object({ action: z.literal('disable'), ...existing }).strict(),
  z.object({ action: z.literal('delete'), ...existing }).strict(),
  z.object({ action: z.literal('reapply'), ...existing }).strict(),
  z.object({ action: z.literal('restore'), ...existing }).strict(),
]);
export type Command = z.infer<typeof firewallCommand>;
export type Capabilities = {
  allowDisable: boolean;
  allowOpenInbound: boolean;
  allowRestrictedOutbound: boolean;
  managementPort: number | null;
};

export type PolicyInfo = {
  key: string;
  name: string;
  revision: string;
  version: number | null;
  state: 'pending' | 'review' | 'active';
  enabled: boolean;
  inbound: number;
  outbound: number;
  target: 'VM' | 'Public interface';
};
export type MachineSummary = {
  id: number; name: string; region: string; status: string;
  included: boolean; policy: PolicyInfo | null;
};
export type Inventory = { machines: MachineSummary[] };
export type Revision = { version: number; updated: string; policy: Policy };
export type Detail = {
  machine: MachineSummary; policy: Policy | null; capabilities: Capabilities;
  history: Revision[]; verified: boolean; stopped: boolean; restore: boolean;
  target: 'VM' | 'Public interface' | null; blocked: string | null;
};
