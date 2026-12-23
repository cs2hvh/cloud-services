import type { SupabaseClient } from "@supabase/supabase-js";

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const VM_STATUSES = ["running", "stopped", "suspended", "provisioning", "error", "failed"];

// Auth emails live outside user_profiles. Stop at the exact match and keep
// only its ID. Never return the auth directory or cache customer records.
export async function emailOwner(db: SupabaseClient, email: string) {
  const address = email.trim().toLowerCase();
  const perPage = 1000;
  for (let page = 1; ; page++) {
    const { data, error } = await db.auth.admin.listUsers({ page, perPage });
    if (error || !data?.users) throw new Error("Email directory unavailable");
    const matched = data.users.find(user => user.email?.toLowerCase() === address);
    if (matched) return matched.id;
    if (!data.users.length || data.nextPage == null && data.users.length < perPage) return null;
  }
}

// Count only records for the visible page. A capped or failed read never
// masquerades as zero inventory.
export async function countsForPage(
  db: SupabaseClient, table: "servers" | "game_servers" | "clusters", ids: string[],
) {
  const key = table === "game_servers" ? "user_id" : "owner_id";
  const counts = new Map<string, number>();
  if (!ids.length) return counts;
  try {
    let read = 0;
    for (;;) {
      let query = db.from(table).select(key, { count: "exact" }).in(key, ids);
      if (table === "servers") query = query.in("status", VM_STATUSES);
      const { data, count, error } = await query.order("id").range(read, read + 499);
      if (error || !data || count == null || (!data.length && read < count)) return null;
      for (const row of data as unknown as Record<string, string>[]) {
        counts.set(row[key], (counts.get(row[key]) ?? 0) + 1);
      }
      read += data.length;
      if (read >= count) return read === count ? counts : null;
    }
  } catch { return null; }
}

export function resourceCount(counts: Map<string, number> | null, id: string) {
  return counts === null ? null : counts.get(id) ?? 0;
}
