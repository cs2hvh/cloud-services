import { isIP } from "node:net";
import { LinodeClient } from "@/lib/services/linode/client";

// The instance endpoint owns the choice between boot-profile networking and
// instance interfaces. Do not infer that choice from a failed list request.
type Raw = Record<string, unknown>;
type RouteRole = "default" | "eligible" | "ineligible" | "unknown";
type Kind = "Public" | "VLAN" | "VPC" | "RDMA VPC" | "Unknown";

interface Adapter {
  kind: Kind;
  verified: boolean;
  firewallCount: number | null;
  mac: string | null;
  ipv4: RouteRole;
  ipv6: RouteRole;
  firewall: boolean | null;
  addresses: string[];
  version: number | null;
  updated: string | null;
  primary: boolean | null;
  active: boolean | null;
}

interface Group {
  profile: string | null;
  helper: boolean | null;
  adapters: Adapter[];
}

interface Revision {
  created: string;
  version: number;
  kind: Kind;
  mac: string | null;
  ipv4: boolean | null;
  ipv6: boolean | null;
}

export interface InterfaceInventory {
  mode: "instance" | "profiles" | "unsupported";
  groups: Group[];
  history: Revision[] | null;
  historySupported: boolean;
  observedAt: string;
}

function object(value: unknown): Raw | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Raw : null;
}

function bool(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function positive(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function timestamp(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?$/.test(value)) return null;
  const ms = Date.parse(/(Z|[+-]\d\d:\d\d)$/.test(value) ? value : value + "Z");
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function macAddress(value: unknown) {
  return typeof value === "string" && /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(value) ? value : null;
}

function kindOf(row: Raw): Kind {
  if (object(row.public) || row.purpose === "public") return "Public";
  if (object(row.vlan) || row.purpose === "vlan") return "VLAN";
  if (object(row.vpc) || row.purpose === "vpc") return "VPC";
  if (object(row.rdma_vpc)) return "RDMA VPC";
  return "Unknown";
}

function role(row: Raw, routes: Raw | null, family: "ipv4" | "ipv6"): RouteRole {
  const id = positive(row.id);
  const selected = positive(routes?.[family + "_interface_id"]);
  const eligible = routes?.[family + "_eligible_interface_ids"];
  const current = bool(object(row.default_route)?.[family]);
  if (id && selected && current !== null && current !== (id === selected)) return "unknown";
  if (current === true || (id && id === selected)) return "default";
  if (!id || !Array.isArray(eligible)) return "unknown";
  return eligible.includes(id) ? "eligible" : "ineligible";
}

function adapter(row: Raw, routes: Raw | null): Adapter {
  const addresses = new Set<string>();
  function add(value: unknown) {
    if (typeof value !== "string") return;
    const [ip, prefix, extra] = value.split("/");
    const version = isIP(ip);
    if (!version || extra !== undefined || ip.includes("%")) return;
    if (prefix !== undefined && (!/^\d{1,3}$/.test(prefix) || Number(prefix) > (version === 4 ? 32 : 128))) return;
    addresses.add(value);
  }
  // Shared IP arrays can identify other tenants. Restrict this projection to
  // directly assigned addresses and omit platform labels and parent IDs.
  const target = object(row.public) ?? object(row.vpc) ?? object(row.rdma_vpc);
  const v4 = object(target?.ipv4);
  const v6 = object(target?.ipv6);
  for (const list of [v4?.addresses, v6?.slaac]) {
    if (Array.isArray(list)) for (const a of list) add(object(a)?.address);
  }
  add(object(row.vlan)?.ipam_address ?? row.ipam_address);
  add(object(row.ipv4)?.vpc);
  return {
    kind: kindOf(row), verified: false, firewallCount: null, mac: macAddress(row.mac_address),
    ipv4: role(row, routes, "ipv4"), ipv6: role(row, routes, "ipv6"),
    firewall: row.firewall_id === null ? false : positive(row.firewall_id) ? true : null,
    addresses: [...addresses], version: positive(row.version), updated: timestamp(row.updated),
    primary: bool(row.primary), active: bool(row.active),
  };
}

function scopedList(value: unknown, id: number): Raw[] {
  if (!Array.isArray(value)) throw new Error("Missing network records");
  return value.map(entry => {
    const row = object(entry);
    if (!row || (row.linode_id != null && row.linode_id !== id)) throw new Error("Invalid network record");
    return row;
  });
}

function recentVersions(payload: unknown, id: number, since: string): Revision[] | null {
  const list = object(payload)?.data;
  if (!Array.isArray(list) || !Number.isFinite(Date.parse(since))) return null;
  const revisions: Revision[] = [];
  for (const value of list) {
    const entry = object(value);
    if (entry?.linode_id !== id) continue;
    const version = positive(entry.version);
    const created = timestamp(entry.created);
    if (!created || Date.parse(created) < Date.parse(since) || !version) continue;
    let details: unknown = entry.interface_data;
    if (typeof details === "string") {
      try { details = JSON.parse(details); } catch { details = null; }
    }
    const row = object(details) ?? {};
    if (row.linode_id != null && row.linode_id !== id) continue;
    const defaults = object(row.default_route);
    revisions.push({
      created, version, kind: kindOf(row), mac: macAddress(row.mac_address),
      ipv4: bool(defaults?.ipv4), ipv6: bool(defaults?.ipv6),
    });
  }
  return revisions.sort((a, b) => b.created.localeCompare(a.created)).slice(0, 10);
}

async function read(path: string) {
  return LinodeClient.request<Raw>("GET", path, undefined, { timeout: 5500, retry: false });
}

async function readHistory(path: string) {
  // The beta endpoint rejects ordering by creation time and may return the
  // oldest rows first. Only rank complete, bounded results in recentVersions.
  const url = path + "/interfaces/history?page_size=500";
  const first = await read(url);
  const pages = first.pages ?? 1;
  if (!Array.isArray(first.data) || typeof pages !== "number" || !Number.isInteger(pages) ||
      pages < 0 || pages > 3 || (first.page != null && first.page !== 1)) return null;
  const data = [...first.data];
  if (pages > 1) {
    const rest = await Promise.all(Array.from({ length: pages - 1 }, (_, i) => read(url + "&page=" + (i + 2))));
    for (const [index, page] of rest.entries()) {
      if (page.page !== index + 2 || page.pages !== pages || page.results !== first.results || !Array.isArray(page.data)) return null;
      data.push(...page.data);
    }
  }
  if (first.results != null && first.results !== data.length) return null;
  return { data };
}

// Some profile-interface collections use a bare array, others a page or
// a single item. Never follow a URL from a response, only numeric children
// of the already verified server and configuration.
export function interfaceRows(value: unknown, instance: number, profile: number | null): Raw[] {
  const body = object(value);
  const list = Array.isArray(value) ? value : body?.interfaces ?? body?.data ?? (positive(body?.id) ? [body] : null);
  const rows = scopedList(list, instance);
  if ((body?.results != null && body.results !== rows.length) || Number(body?.pages) > 1 ||
      rows.some(row => !positive(row.id) || (row.config_id != null && row.config_id !== profile)) ||
      new Set(rows.map(row => row.id)).size !== rows.length) {
    throw new Error("Incomplete interface inventory");
  }
  return rows;
}

async function inspect(path: string, instance: number, profile: number | null, row: Raw, routes: Raw | null) {
  const fallback = adapter(row, routes);
  const id = positive(row.id);
  if (!id) return fallback;
  const detailPath = path + "/" + id;
  const [detail, policies] = await Promise.all([
    read(detailPath).catch(() => null),
    profile === null && (fallback.kind === "Public" || fallback.kind === "VPC")
      ? read(detailPath + "/firewalls?page_size=500").catch(() => null) : null,
  ]);
  if (!detail) return fallback;
  if (detail.id !== id || kindOf(detail) !== fallback.kind ||
      (detail.linode_id != null && detail.linode_id !== instance) ||
      (detail.config_id != null && detail.config_id !== profile)) {
    throw new Error("Interface assignment changed");
  }
  const result = adapter(detail, routes);
  result.verified = true;
  if (Array.isArray(policies?.data) && policies.results === policies.data.length && policies.page === 1 &&
      Number(policies.pages) <= 1 && policies.data.every(row => ["enabled", "disabled"].includes(object(row)?.status as string))) {
    result.firewallCount = policies.data.length;
    result.firewall = policies.data.some(row => object(row)?.status === "enabled");
  }
  return result;
}

export async function readInterfaces(id: number, owner: string, createdAt: string): Promise<InterfaceInventory> {
  const base = `/linode/instances/${id}`;
  const vm = await read(base);
  if (vm.id !== id || (Array.isArray(vm.tags) && vm.tags.some(
    tag => typeof tag === "string" && /^owner:/i.test(tag) && tag !== "owner:" + owner,
  ))) throw new Error("Unconfirmed server identity");

  if (vm.interface_generation === "legacy_config") {
    // Configuration profiles embed all their interfaces. Do not assume any
    // profile is booted or turn its preferred route into a live route.
    const response = await read(base + "/configs?page_size=500");
    if (Number(response.pages) > 1) throw new Error("Incomplete profile list");
    const groups = await Promise.all(scopedList(response.data, id).map(async (profile, i) => {
      const config = positive(profile.id);
      const path = base + "/configs/" + config + "/interfaces";
      const group = { profile: `Boot profile ${i + 1}`, helper: bool(object(profile.helpers)?.network) };
      // Bound the secondary reads when there are many boot profiles.
      const fresh = config && i < 4 ? await read(path).catch(() => null) : null;
      if (!fresh) return { ...group, adapters: scopedList(profile.interfaces, id).map(row => adapter(row, null)) };
      const rows = interfaceRows(fresh, id, config);
      return { ...group, adapters: await Promise.all(rows.map(row => inspect(path, id, config, row, null))) };
    }));
    return { mode: "profiles", groups, history: null, historySupported: false, observedAt: new Date().toISOString() };
  }

  if (vm.interface_generation !== "linode") {
    return { mode: "unsupported", groups: [], history: null, historySupported: false, observedAt: new Date().toISOString() };
  }

  // History is a v4beta operation. The shared client concatenates paths with
  // its versioned base URL. Stay on that same origin, including local proxies.
  const api = process.env.LINODE_API_URL || "https://api.linode.com/v4";
  const beta = api.endsWith("/v4") ? "beta" : "";
  const [inventory, settings, versions] = await Promise.all([
    read(base + "/interfaces"),
    read(base + "/interfaces/settings").catch(() => null),
    readHistory(beta + base).catch(() => null),
  ]);
  const routes = object(settings?.default_route);
  const list = Array.isArray(inventory) ? inventory : inventory.interfaces ?? inventory.data;
  const adapters = await Promise.all(scopedList(list, id).map((row, index) =>
    index < 4 ? inspect(base + "/interfaces", id, null, row, routes) : adapter(row, routes)));
  return {
    mode: "instance",
    groups: [{ profile: null, helper: bool(settings?.network_helper), adapters }],
    history: recentVersions(versions, id, createdAt),
    historySupported: true,
    observedAt: new Date().toISOString(),
  };
}
