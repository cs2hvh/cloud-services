export const products = {
  firewall: "Firewall", vpc: "VPC", vlan: "VLAN", private_ipv4: "Private IPv4",
  public_ipv4: "Additional public IPv4", reserved_ipv4: "Reserved IPv4", ipv6_range: "IPv6 range",
  ipv4_share: "Shared IPv4", upgrade: "Interface upgrade", lb_node: "Existing listener backend",
} as const;
export type Product = keyof typeof products;
export const kinds = { ...products, vpc_link: "VPC attachment", load_balancer: "Load balancer" };
export const views = {
  resources: "VM resources", allowances: "VM allowances", balancers: "Load balancers",
  quotas: "Regional quotas", changes: "Approval history",
};
export type View = keyof typeof views;
export const states: Record<View, string[]> = {
  resources: ["pending", "review", "active", "removed"],
  allowances: ["enabled", "disabled"],
  balancers: ["pending", "review", "active", "deleted", "failed"],
  quotas: ["enabled", "disabled"],
  changes: ["enabled", "disabled"],
};
export type Item = {
  ref: string; owner: string; vm: number | null; name: string | null; region: string;
  kind: string; state: string; description: string; time: string;
};
export type Inventory = { rows: Item[]; total: number; page: number; pages: number };
export type Prepared = {
  revision: string; owner: string; region: string; enabled: boolean; current: string;
} & (
  { type: "grant"; vm: number; name: string; kind: Product } |
  { type: "quota"; used: number; limit: number; eligible: boolean }
);
export const labelOf = (kind: string) => Object.hasOwn(kinds, kind) ? kinds[kind as keyof typeof kinds] : kind;
export const limit = 25;
