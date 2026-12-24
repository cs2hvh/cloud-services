import { z } from "zod";

export const key = z.string().uuid();
const label = z.string().trim().min(3).max(48).regex(/^[a-zA-Z0-9][a-zA-Z0-9._ -]+[a-zA-Z0-9]$/);
const port = z.number().int().min(1).max(65535);
const throttle = z.number().int().min(0).max(20);
const confirmed = z.literal(true);
const base = { confirm: confirmed, revision: key };
const target = { ...base, listener_id: key };
export const createLoadBalancer = z.object({
  label, region: z.string().regex(/^[a-z0-9-]{2,48}$/), client_conn_throttle: throttle, confirm: confirmed,
}).strict();

const listener = {
  port, protocol: z.enum(["tcp", "http", "https"]),
  algorithm: z.enum(["roundrobin", "leastconn", "source"]),
  stickiness: z.enum(["none", "table", "http_cookie"]),
  check: z.enum(["none", "connection", "http", "http_body"]),
  check_interval: z.number().int().min(2).max(3600),
  check_timeout: z.number().int().min(1).max(30),
  check_attempts: z.number().int().min(1).max(30),
  check_path: z.string().max(255).regex(/^\/[a-zA-Z0-9/%?&=.-]*$/).optional(),
  check_body: z.string().trim().min(1).max(255).optional(),
  check_passive: z.boolean(),
  ssl_cert: z.string().trim().min(1).max(65536).optional(),
  ssl_key: z.string().trim().min(1).max(16384).optional(),
};
const backend = {
  port, weight: z.number().int().min(1).max(255), mode: z.enum(["accept", "reject", "drain", "backup"]),
};
export const loadBalancerCommand = z.discriminatedUnion("action", [
  z.object({ ...base, action: z.literal("update"), label, client_conn_throttle: throttle }).strict(),
  z.object({ ...base, action: z.literal("delete"), expected_label: z.string().min(3).max(48) }).strict(),
  z.object({ ...base, action: z.literal("listener.create"), ...listener }).strict(),
  z.object({ ...target, action: z.literal("listener.update"), ...listener }).strict(),
  z.object({ ...target, action: z.literal("listener.delete"), expected_port: port }).strict(),
  z.object({ ...target, action: z.literal("backend.add"), server_id: z.number().positive().int().safe(), ...backend }).strict(),
  z.object({ ...target, action: z.literal("backend.update"), backend_id: key, ...backend }).strict(),
  z.object({ ...target, action: z.literal("backend.remove"), backend_id: key }).strict(),
]).superRefine((cmd, ctx) => {
  if (!("protocol" in cmd)) return;
  const invalid = (field: string) => ctx.addIssue({ code: "custom", path: [field], message: "Invalid listener setting." });
  if (cmd.check_timeout >= cmd.check_interval) invalid("check_timeout");
  if ((cmd.check === "http" || cmd.check === "http_body") !== !!cmd.check_path) invalid("check_path");
  if ((cmd.check === "http_body") !== !!cmd.check_body) invalid("check_body");
  if (cmd.protocol === "tcp" && cmd.stickiness !== "none") invalid("stickiness");
  if (cmd.protocol !== "https" && (cmd.ssl_cert || cmd.ssl_key)) invalid("protocol");
  if (cmd.protocol === "https" && ((cmd.action === "listener.create" && !cmd.ssl_cert) ||
      !!cmd.ssl_cert !== !!cmd.ssl_key)) invalid("ssl_cert");
});

export type Create = z.infer<typeof createLoadBalancer>;
export type Command = z.infer<typeof loadBalancerCommand>;
export type ListenerCommand = Extract<Command, { protocol: string }>;
export type BackendCommand = Extract<Command, { action: `backend.${string}` }>;
export type Summary = {
  id: string; label: string; region: string; state: "active" | "pending" | "review";
  revision: string; client_conn_throttle: number; created_at: string;
  listener_count: number; backend_count: number;
};
export type Inventory = {
  items: Summary[];
  allowances: Array<{ region: string; max_balancers: number; used: number; available: number }>;
};
export type Backend = {
  id: string; server_id: number; name: string; port: number; weight: number;
  mode: Extract<BackendCommand, {weight: number}>["mode"]; status: "UP" | "DOWN" | "Unknown";
};
export type Listener = Omit<ListenerCommand, "action" | "confirm" | "revision" | "ssl_key" | "ssl_cert"> & {
  id: string; certificate_name: string | null; fingerprint: string | null; backends: Backend[];
};
export type Candidate = { id: number; name: string; status: string };
export type Detail = {
  balancer: Summary;
  frontend: null | { ipv4: string | null; ipv6: string | null; hostname: string | null;
    transfer_in_mb: number | null; transfer_out_mb: number | null };
  listeners: Listener[]; candidates: Candidate[]; observed_at: string | null;
};
export type Sample = [number, number];
export type Metrics = { connections: Sample[]; inbound: Sample[]; outbound: Sample[] };
