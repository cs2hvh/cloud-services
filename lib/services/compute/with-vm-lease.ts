import { after } from "next/server";
import { acquireVmMutation, VmLockError } from "./mutation-lock";

export type VmBackground = (task: () => Promise<void>) => void;

/** Keep a lease through the response and the operation's completion watcher.
 * An interrupted worker leaves the time-bounded lease in place.
 */
export async function withVmLease<T>(
  serverId: number,
  kind: string,
  run: (defer: VmBackground) => Promise<T>,
  ttlSeconds = 1800,
): Promise<T> {
  const lease = await acquireVmMutation(serverId, kind, ttlSeconds);
  let deferred = false;
  try {
    return await run(task => {
      if (deferred) throw new Error("An operation can have only one completion watcher.");
      after(async () => {
        try { await task(); }
        finally { await lease.release(); }
      });
      deferred = true;
    });
  } finally {
    if (!deferred) await lease.release();
  }
}

export function guardVmFlow<T extends {server: {id: number}}, R>(
  kind: string, run: (input: T, defer: VmBackground) => Promise<R>,
) {
  return async (input: T) => {
    try {
      return await withVmLease(input.server.id, kind, defer => run(input, defer));
    } catch (error) {
      if (error instanceof VmLockError) {
        return { ok: false as const, status: error.status, message: error.message };
      }
      throw error;
    }
  };
}
