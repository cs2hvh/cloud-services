import { z } from "zod";
import { key, type Summary } from "./schema";

const positive = z.number().int().positive().safe();
const node = z.object({
  id: key, provider_id: positive, server_id: positive, instance_id: positive,
  address: z.string().ip({ version: "v4" }), port: positive.max(65535),
}).strict();
const config = z.object({
  id: key, provider_id: positive, port: positive.max(65535), protocol: z.enum(["tcp", "http", "https"]),
  nodes: z.array(node),
}).strict();
export const record = z.object({
  id: key, owner_id: key, label: z.string(), region: z.string(), provider_id: positive.nullable(),
  state: z.enum(["pending", "active", "review"]), revision: key, client_conn_throttle: z.number().int().min(0).max(20),
  created_at: z.string(), inventory: z.object({ listeners: z.array(config) }).strict(),
});
export const columns = "id,owner_id,label,region,provider_id,state,revision,client_conn_throttle,created_at,inventory";
export type RecordRow = z.infer<typeof record>;
export type Config = z.infer<typeof config>;
export type NodeRow = z.infer<typeof node>;
export type Raw = Record<string, unknown>;

export function summary(row: RecordRow): Summary {
  return {
    id: row.id, region: row.region, label: row.label, state: row.state, revision: row.revision,
    client_conn_throttle: row.client_conn_throttle, created_at: row.created_at,
    listener_count: row.inventory.listeners.length,
    backend_count: row.inventory.listeners.reduce((sum, item) => sum + item.nodes.length, 0),
  };
}

export class LBError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export function check(condition: unknown, message = "Inventory changed. Refresh or contact support."): asserts condition {
  if (!condition) throw new LBError(409, message);
}
export function id(value: unknown) {
  const result = positive.safeParse(value);
  check(result.success);
  return result.data;
}
export function safeRow(raw: unknown, owner: string) {
  const result = record.safeParse(raw);
  if (!result.success || result.data.owner_id !== owner) throw new LBError(503, "Unable to verify load balancer inventory.");
  return result.data;
}
export const table = "compute_load_balancers";
export const registry = "compute_vm_network_resources";
