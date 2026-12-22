# VM billing and recovery runbook

This covers the customer web checkout, its billing worker and the Linode reconciliation handler. The operator application ships separately. A web release does not update its deletion code or its financial reports.

## Deployment sequence

1. Compare the applied migration log with the repository, rehearse on a disposable database and validate the service role's access. The billing migration requires the existing `servers.billing_service_id`, `plan_slug`, `hourly_cost`, `billing_end`, `billing.service_meters`, charge RPC and unique service-hour constraint. Verify the server status constraints and actual hourly rate precision.
2. Install the VM lease migration before using operation recovery. Apply [compute meter intervals](../../supabase/migrations/20261222150001_compute_meter_intervals.sql) and [recovery intents](../../supabase/migrations/20261222150002_compute_recovery_intents.sql). They take short write locks when installing triggers. Allow the API schema cache to refresh. Confirm that authenticated customer roles cannot read either history or recovery tables. The migration makes no wallet movement.
3. The first migration observes state only from its installation timestamp. The first fully covered period starts at the next UTC hour. Do not treat pre-installation history as billable evidence. Allow capture to run for a full hour before switching the sweep. Compare a scoped dry run with known server, meter and catalog records before enabling the new worker. Keep a single active sweep schedule.
4. Release the web and v1 handlers, deployed worker and separate operator application with consistent billing behavior. Verify the actual deployment revision, timer receipts, server clock and failure alerts. Confirm that deleting through the operator application cannot collect an extra legacy debit.
5. If a release fails, preserve both history tables and all operation evidence. Stop an affected automation before replacing it. Do not run an older worker on historical periods or drop the capture triggers without recording the resulting evidence gap.

## Meter history and deterministic replay

The [hourly sweep](../../scripts/billing/sweep.ts) uses `billing.compute_hour_intervals` to read the VM and meter state during the requested completed UTC hour. History is preserved after deletion. Each state has a start and an exclusive end, payer, plan, units and frozen VM quote. The worker resolves the historical price model and submits one candidate per service to the existing `billing.charge_service_hour`. That transaction retains existing discounts, insufficient-balance behavior, ledger writes and the unique claim on service type, service and period. No second payment path was added.

- A meter first opened during the hour follows the existing overlapping-start rule. Opening at or after the end never qualifies. Stopped VMs remain allocated and billable.
- A machine deleted after the hour remains eligible for the earlier hour. A partial final hour remains uncharged. A change between running and stopped alone does not change the price.
- Changed rate, plan, payer, meter identity or units within a single otherwise billable hour raises a review finding. No blended rate or new proration policy is assumed. Missing state, inconsistent owner, unknown status or a gap in evidence also requires review. Check the history and already-claimed ledger rows before considering any adjustment.
- A named replay refuses current-state substitution. A normal scheduled run on an older schema only falls back to its previous open-meter behavior when PostgREST explicitly reports the missing function. A warning during this fallback needs investigation after rollout. A history failure during a full sweep is counted as a problem while other service families continue.
- Historical replay uses the original charge RPC and its then-current discount-grant state. A missing historical grant or prepaid balance cannot be reconstructed from resource intervals alone. Do not automatically collect an old unclaimed period without first checking the customer's ledger and credit history.

Review the capture boundary, uniqueness and unresolved cases with read-only queries.

```sql
select captured_at from billing.compute_history_start;

select service_id, period_start, count(*)
from billing.service_charges
where service_type = 'compute'
group by service_id, period_start having count(*) > 1;

select started_at, period_start, outcomes, problems, problem_lines
from billing.sweep_runs
where mode = 'apply' order by started_at desc limit 5;
```

For a reviewed completed hour, run a **dry run** in the configured worker environment. Substitute the intended ISO timestamp for the placeholder.

```sh
node --experimental-strip-types scripts/billing/sweep.ts --service compute --period "$UTC_HOUR" --verbose
```

The scoped command skips inference settlement and does not refresh the full-sweep heartbeat. A dry-run count is not evidence that a wallet was charged. Actual collection requires `--apply` and an independently reconciled billing decision. Never replay a broad historical range to repair an unidentified gap.

## Operation recovery

Existing scheduling is sufficient. The inference Worker calls `POST /api/internal/linode/reconcile` at minute 15 every six hours UTC. The web handler calls `reconcileLinodeInstances()`, which runs [stale operation recovery](../../lib/billing/compute-recovery.ts) after the power reconciliation pass when provisioning rows exist and the fleet visibility guard allows it. No new cron is needed. The manual operator trigger in this checkout uses the same function.

The recovery table captures new initial allocations, resizes with their quoted terms and restores with their backup identity on the server-side state transition. A deployment started before this migration has no trusted intent. Never read financial terms from an editable progress display. Recovery waits 75 minutes for normal handlers, checks the per-VM mutation lease, verifies row identity and a live billing meter, then rechecks the tagged owner, instance, region, plan and power state directly with the provider. The final update requires the same operation start time and an unchanged provisioning status.

- A metered allocation can become ready after a confirmed boot. Check the original provisioning hold against wallet activity for every repaired allocation. A missing meter or hold receipt requires investigation. Recovery never repeats a debit, refund or create request.
- Resize recovery requires the captured target, size, backup state and quote to match the observed VM. Compare the legacy active row with the confirmed server rate if the helper reports a failure.
- A restore requires one successful event matching both the VM and backup ID after the request. Some accounts omit event details or lack permission. Leave these restores for review rather than trusting a running VM as proof.
- A missing provider resource, interrupted pre-insert create, failed setup refund or request accepted before its target was saved still needs operator reconciliation. Confirm provider evidence before taking any destructive action.

`summary.recovery` reports repaired, review, deferred, errors and holdsToVerify. The main pass separately reports power repairs, orphan errors and aborted visibility checks. Check remaining operations after a run. A bounded pass can defer work, and a long review backlog requires investigation.

```sql
select kind, count(*), min(captured_at) as oldest
from billing.compute_recovery_intents
where captured_at < now() - interval '75 minutes'
group by kind;
```

## Cost and margin

The admin-only `GET /api/admin/linode/costs` returns aggregate `summary` data and an observation timestamp. It pairs open compute meters with allocated VMs and current catalog costs by region and plan. Backup cost uses the stored base backup list price. Reported gross profit is quoted hourly price less that estimated cost, and gross margin divides that difference by quoted price. Monthly figures use 720 hours. Check matched inventory, unmatched meter and price counts, negative margins and the oldest catalog refresh first. Unknown totals remain null.

These figures estimate the current fleet's run rate. They exclude actual invoices, discounts, taxes, account-wide transfer, detached storage, untracked instances and any unknown backup or catalog costs. They are unsuitable for recognizing revenue. Reconcile supplier statements, paid ledger activity, unapplied holds and separate resource charges before making margin decisions.
