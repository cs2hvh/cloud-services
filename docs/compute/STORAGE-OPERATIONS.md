# VM block storage operations

## Rollout

Apply the deletion protection and VM lease migrations before [the volume migration](../../supabase/migrations/20261222153000_compute_volume_allowances.sql). The migration is part of the pending release. It defines the ownership ledger, operation fields and reservation RPC together. No allowance is enabled by default.

An operator with database administration rights can grant an owner a regional allowance in `public.compute_volume_allowances`. Set `platform_funded` only after approving the upstream cost and both the count and GB limits. Disabling it stops new reservations. It does not remove existing volumes or stop their upstream costs. This workflow does not charge retail balances. Detached, pending and unresolved volumes count toward the allowance.

## Schedule and monitoring

The [scheduled worker](../../workers/inference/src/index.ts) calls [the internal operations route](../../app/api/internal/linode/operations/route.ts) every five minutes, starting at minute 02 UTC. The route invokes [reconcileStorageVolumes()](../../lib/services/compute/providers/linode/storage-reconcile.ts). The optional batch size is 1–50, default 12, with three concurrent observers. Rows become eligible after two minutes. The observer only issues provider GETs. It never retries provisioning, attachment, detachment or deletion.

The route returns a `volumes` report with `checked`, `completed`, `pending`, `review` and `errors`. A failed inventory query, unresolved review or observation error makes the operations route return HTTP 503. Alert on these runs. Check repeated pending items if backlog grows. An unconfirmed operation older than 15 minutes is flagged for review even when the stored state still says `creating`, `attaching`, `detaching` or `deleting`. A row awaiting confirmation can keep its VM association after the VM lease expires. The deletion and migration guards intentionally block operations until the link is cleared.

Use this read-only query to locate unresolved records. Keep the result in the operator environment.

```sql
select id, owner_id, server_id, region, label, size_gb, provider_volume_id,
       state, pending_action, target_profile_id, updated_at, last_checked_at
from public.compute_volumes
where state in ('creating', 'attaching', 'detaching', 'deleting', 'review')
order by updated_at, id;
```

## Investigating an unresolved operation

Check account access, VM owner and regional assignment before interpreting any missing result. Verify the generated volume label, both ownership tags, volume size and region against the ledger. Do not expose tags, lease tokens or provider details to customers.

| Operation | Required evidence |
| --- | --- |
| Create | A lost creation reply can be recovered only from one exact label match with the original tags, corroborated by a direct ID lookup showing an active detached volume. An empty result does not release quota. |
| Attach | The volume must be active on the recorded VM and mapped in the recorded boot profile. |
| Detach | A direct lookup must return the same managed volume, active with no assigned VM. |
| Delete | A direct lookup must return 404 and a complete exact-label query must return zero results. Only then does the observer mark the row `deleted`, clear its VM association and release quota. |

A failed or ambiguous read, mismatched ownership, missing original intent or unexpected attachment leaves the reservation intact. For these cases verify permissions and provider activity, then run the observer again. Escalate contradictory or missing evidence to the storage operator for manual reconciliation. Do not delete ledger rows, fabricate ownership tags, or repeat the original write to resolve uncertainty. A fresh delete always requires explicit owner confirmation of the exact volume label.
