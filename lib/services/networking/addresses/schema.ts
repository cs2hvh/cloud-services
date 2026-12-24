import { z } from "zod";

const confirmation = { name: z.string().min(1).max(128), acknowledged: z.literal(true) };
const selected = { key: z.string().uuid(), revision: z.string().min(1).max(80) };
const extraIp = z.enum(["private_ipv4", "public_ipv4"]);
const peer = { peer: z.number().int().positive().safe(), peerName: z.string().min(1).max(128) };
const movable = z.enum(["public_ipv4", "reserved_ipv4", "ipv6_range"]);

export const addressCommand = z.discriminatedUnion("action", [
  z.object({ action: z.literal("allocate"), ...confirmation, kind: extraIp }).strict(),
  z.object({ action: z.literal("release"), ...confirmation, ...selected, kind: extraIp }).strict(),
  z.object({ action: z.literal("reserve"), ...confirmation }).strict(),
  z.object({ action: z.literal("assign"), ...confirmation, ...selected }).strict(),
  z.object({ action: z.literal("unreserve"), ...confirmation, ...selected }).strict(),
  z.object({ action: z.literal("route_ipv6"), ...confirmation, prefix: z.union([z.literal(56), z.literal(64)]) }).strict(),
  z.object({ action: z.literal("remove_ipv6"), ...confirmation, ...selected }).strict(),
  z.object({ action: z.literal("move"), ...confirmation, ...selected, ...peer, kind: movable }).strict(),
  z.object({ action: z.literal("share"), ...confirmation, ...selected, ...peer }).strict(),
  z.object({ action: z.literal("unshare"), ...confirmation, ...selected }).strict(),
  z.object({ action: z.literal("reverse_dns"), ...confirmation, address: z.string().ip(),
    hostname: z.string().trim().max(253).toLowerCase()
      .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/).nullable() }).strict(),
]);
export type AddressCommand = z.infer<typeof addressCommand>;
export const addressKinds = ["private_ipv4","public_ipv4","reserved_ipv4","ipv6_range","ipv4_share"] as const;
export type AddressKind = typeof addressKinds[number];
