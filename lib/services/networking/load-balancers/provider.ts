import { isIP } from "node:net";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { z } from "zod";
import { LinodeClient } from "@/lib/services/linode/client";
import { check, id, LBError, type Raw, type RecordRow } from "./model";
import type { Backend, Detail, Listener, ListenerCommand, Metrics, Sample } from "./schema";

export const providerLabel = (local: string) => "lb-" + local.replaceAll("-", "").slice(0, 28);
export const nodeLabel = (local: string) => "vm-" + local.replaceAll("-", "").slice(0, 26);
export const tags = (row: RecordRow) => ["panel", "owner:" + row.owner_id, "managed-lb:" + row.id];
export const url = (row: RecordRow) => "/nodebalancers/" + id(row.provider_id);
export function read(path: string) {
  return LinodeClient.request<Raw>("GET", path, undefined, { retry: false, timeout: 8000 });
}
export async function list(path: string) {
  const page = await read(path + "?page_size=500");
  check(Array.isArray(page?.data) && page.page === 1 &&
    (page.pages === 1 || (page.pages === 0 && !page.data.length)) &&
    page.data.length === page.results && page.data.every(item => item && typeof item === "object"),
  "The provider inventory is incomplete. Refresh before changing it.");
  return page.data as Raw[];
}

export async function checkCreation(region: string) {
  const [location, settings] = await Promise.all([
    read("/regions/" + encodeURIComponent(region)), read("/networking/firewalls/settings"),
  ]);
  check(location.id === region && location.status === "ok" && Array.isArray(location.capabilities) &&
    location.capabilities.includes("NodeBalancers"), "Load balancing is unavailable in this region.");
  const defaults = settings.default_firewall_ids as Raw | undefined;
  check(defaults?.nodebalancer === null, "The default network policy requires operator review.");
}

export async function ownedHost(row: RecordRow) {
  const host = await read(url(row));
  const expected = tags(row);
  check(host.id === row.provider_id && host.label === providerLabel(row.id) && host.region === row.region &&
    host.type === "common" && host.backend_connectivity === "legacy" && !host.lke_cluster &&
    Array.isArray(host.tags) && host.tags.length === expected.length &&
    expected.every(tag => (host.tags as unknown[]).includes(tag)),
  "This load balancer’s assignment could not be verified. Contact support.");
  check(host.client_conn_throttle === row.client_conn_throttle, "Throttle settings changed outside this service. Contact support.");
  return host;
}

function frontend(host: Raw): Detail["frontend"] {
  const transfer = host.transfer as Raw | undefined;
  const nonnegative = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
  return {
    ipv4: typeof host.ipv4 === "string" && isIP(host.ipv4) === 4 ? host.ipv4 : null,
    ipv6: typeof host.ipv6 === "string" && isIP(host.ipv6) === 6 ? host.ipv6 : null,
    hostname: typeof host.hostname === "string" && /^[a-z0-9.-]+$/i.test(host.hostname) ? host.hostname : null,
    transfer_in_mb: nonnegative(transfer?.in), transfer_out_mb: nonnegative(transfer?.out),
  };
}

// Strip all other provider properties, including ssl_key, ssl_cert and tags.
// A node must agree on parent, opaque label and exact address, not just ID.
const config = z.object({
  algorithm: z.enum(["roundrobin", "leastconn", "source"]),
  check: z.enum(["none", "connection", "http", "http_body"]),
  check_attempts: z.number(), check_timeout: z.number(), check_interval: z.number(),
  check_passive: z.boolean(),
});
const mode = z.enum(["accept", "reject", "drain", "backup"]);
const sticky = z.enum(["none", "table", "http_cookie"]);
const text = (v: unknown) => typeof v === "string" && v && !v.includes("-----BEGIN") ? v : null;
export async function snapshot(row: RecordRow) {
  const host = await ownedHost(row);
  const base = url(row) + "/configs";
  const configs = await list(base);
  const known = row.inventory.listeners;
  check(configs.length === known.length && new Set(configs.map(c => c.id)).size === configs.length,
    "The listener inventory differs from the managed records. Contact support.");
  const listeners: Listener[] = [];
  for (const entry of known) {
    const live = configs.find(c => c.id === entry.provider_id);
    check(live && live.nodebalancer_id === row.provider_id && live.port === entry.port && live.protocol === entry.protocol);
    const options = config.parse(live);
    const nodes = await list(base + "/" + entry.provider_id + "/nodes");
    check(nodes.length === entry.nodes.length && new Set(nodes.map(n => n.id)).size === nodes.length,
      "The backend pool includes unmanaged or missing targets. Contact support.");
    const backends: Backend[] = entry.nodes.map(node => {
      const target = nodes.find(n => n.id === node.provider_id);
      check(target && target.nodebalancer_id === row.provider_id && target.config_id === entry.provider_id &&
        target.label === nodeLabel(node.id) && !target.vpc_config_id && !target.subnet_id &&
        target.address === `${node.address}:${node.port}`);
      return {
        id: node.id, server_id: node.server_id, name: `Server #${node.server_id}`, port: node.port,
        weight: id(target.weight), mode: mode.parse(target.mode),
        status: target.status === "UP" || target.status === "DOWN" ? target.status : "Unknown",
      };
    });
    listeners.push({
      ...options, id: entry.id, port: entry.port, protocol: entry.protocol, backends,
      check_path: options.check.startsWith("http") ? text(live.check_path) ?? undefined : undefined,
      check_body: options.check === "http_body" ? text(live.check_body) ?? undefined : undefined,
      stickiness: entry.protocol === "tcp" ? "none" : sticky.parse(live.stickiness),
      certificate_name: text(live.ssl_commonname), fingerprint: text(live.ssl_fingerprint),
    });
  }
  return { frontend: frontend(host), listeners };
}

// Keys exist only in this request and the TLS submission. Never include
// the command or provider error payload in an audit event, log or response.
export function listenerPayload(cmd: ListenerCommand) {
  const body: Raw = {
    port: cmd.port, protocol: cmd.protocol, algorithm: cmd.algorithm, check: cmd.check,
    check_interval: cmd.check_interval, check_timeout: cmd.check_timeout,
    check_attempts: cmd.check_attempts, check_passive: cmd.check_passive,
  };
  if (cmd.check_path) body.check_path = cmd.check_path;
  if (cmd.check_body) body.check_body = cmd.check_body;
  if (cmd.protocol !== "tcp") body.stickiness = cmd.stickiness;
  if (cmd.action === "listener.create") body.nodes = [];
  if (cmd.protocol === "https") {
    body.cipher_suite = "recommended";
    if (cmd.ssl_cert && cmd.ssl_key) {
      try {
        const leaf = new X509Certificate(cmd.ssl_cert);
        const key = createPrivateKey({ key: cmd.ssl_key, format: "pem", passphrase: "" });
        if (Date.parse(leaf.validTo) <= Date.now() || Date.parse(leaf.validFrom) > Date.now() ||
            !leaf.checkPrivateKey(key) || !cmd.ssl_cert.startsWith("-----BEGIN CERTIFICATE-----") ||
            cmd.ssl_cert.includes("PRIVATE KEY") || !/^-----BEGIN (?:RSA |EC )?PRIVATE KEY-----/.test(cmd.ssl_key)) {
          throw new Error();
        }
      } catch {
        throw new LBError(400, "Use a current PEM certificate and its matching unencrypted PEM private key.");
      }
      body.ssl_cert = cmd.ssl_cert;
      body.ssl_key = cmd.ssl_key;
    }
  }
  return body;
}

export async function metrics(row: RecordRow): Promise<Metrics> {
  await ownedHost(row);
  const stats = await read(url(row) + "/stats");
  const data = stats.data as Raw | undefined;
  const traffic = data?.traffic as Raw | undefined;
  function series(input: unknown): Sample[] {
    if (!Array.isArray(input)) return [];
    return input.filter((pair): pair is Sample => Array.isArray(pair) && pair.length === 2 &&
      Number.isSafeInteger(pair[0]) && pair[0] >= Date.parse(row.created_at) && pair[0] <= Date.now() &&
      Number.isFinite(pair[1]) && pair[1] >= 0)
      .sort((a,b) => a[0] - b[0]).slice(-288);
  }
  return { connections: series(data?.connections), inbound: series(traffic?.in), outbound: series(traffic?.out) };
}
