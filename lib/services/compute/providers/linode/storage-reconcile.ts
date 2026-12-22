import { z } from "zod";
import { createWorkerClient } from "@/lib/supabase/server";
import { releaseVmMutation } from "@/lib/services/compute/mutation-lock";
import { LinodeClient } from "@/lib/services/linode/client";
import { volumeColumns, volumeRowSchema } from "./storage-ledger";
import { observeVolume } from "./storage-volumes";

const pendingRow = volumeRowSchema.extend({
  lease_token: z.string().uuid(),
  server_id: z.number().int().positive().safe(),
  updated_at: z.string(),
});
const states = ["creating", "attaching", "detaching", "deleting", "review"];
const expected = { create: "creating", attach: "attaching", detach: "detaching", delete: "deleting" } as const;

// Intended for a service-side scheduled job. Let the request worker finish
// first. Rotate by observation time so unresolved rows never starve later ones.
export async function reconcileStorageVolumes(limit = 12) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error("Invalid storage batch size");
  const db = await createWorkerClient();
  const now = Date.now();
  const { data, error } = await db.from("compute_volumes")
    .select(`${volumeColumns},updated_at`).in("state", states)
    .lt("updated_at", new Date(now - 120_000).toISOString())
    .order("last_checked_at", { ascending: true, nullsFirst: true })
    .order("updated_at").order("id").limit(limit);
  if (error || !data) throw new Error("Could not load outstanding volume operations.");

  const report = { checked: data.length, completed: 0, pending: 0, review: 0, errors: 0 };
  const queue = [...data];
  async function worker() {
    while (queue.length) {
      const item = queue.shift();
      try {
        const parsed = pendingRow.safeParse(item);
        if (!parsed.success) {
          // Old or incomplete rows still rotate to the back of the queue.
          if (item?.id && states.includes(item.state)) {
            const { error: markError } = await db.from("compute_volumes")
              .update({ last_checked_at: new Date(now).toISOString() })
              .eq("id", item.id).eq("state", item.state);
            if (markError) throw markError;
          }
          report.review++;
          continue;
        }
        const row = parsed.data;
        const { data: claimed, error: checkError } = await db.from("compute_volumes")
          .update({ last_checked_at: new Date(now).toISOString() })
          .eq("id", row.id).eq("state", row.state).eq("lease_token", row.lease_token)
          .select("id").maybeSingle();
        if (checkError) throw checkError;
        if (!claimed) { report.pending++; continue; } // another observer advanced the record

        if (!row.pending_action || (row.state !== "review" && expected[row.pending_action] !== row.state)) {
          report.review++;
          continue;
        }
        const { data: vm, error: serverError } = await db.from("servers")
          .select("id,owner_id,provider,linode_id,location,status").eq("id", row.server_id).eq("owner_id", row.owner_id).maybeSingle();
        if (serverError) throw serverError;
        if (!vm || vm.provider !== "linode" || vm.id !== row.server_id || vm.owner_id !== row.owner_id ||
            vm.location !== row.region || !Number.isSafeInteger(vm.linode_id) || vm.linode_id <= 0) {
          report.review++;
          continue;
        }

        // Reconfirm account visibility and the VM's owner before interpreting
        // any volume lookup (especially a 404) as evidence for this customer.
        const instance = await LinodeClient.request<{ id: number; region: string; tags: string[] }>(
          "GET", `/linode/instances/${vm.linode_id}`, undefined, { retry: false, timeout: 6000 },
        );
        const owner = `owner:${vm.owner_id}`;
        if (instance?.id !== vm.linode_id || instance.region !== row.region ||
            !Array.isArray(instance.tags) || !instance.tags.includes(owner) ||
            instance.tags.some(t => /^owner:/i.test(t) && t !== owner)) {
          report.review++;
          continue;
        }
        const completed = await observeVolume({
          id: vm.id, owner: vm.owner_id, instanceId: vm.linode_id, status: vm.status, region: vm.location,
        }, { row });
        if (completed) {
          // This only releases the original lease, never a newer operation.
          await releaseVmMutation(row.server_id, row.lease_token);
          report.completed++;
        } else if (row.state === "review" || now - Date.parse(row.updated_at) >= 900_000) {
          report.review++;
        } else {
          report.pending++;
        }
      } catch {
        report.errors++;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker));
  return report;
}
