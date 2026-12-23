# Compute release recovery and rollback

Release candidates [web #130](https://github.com/cs2hvh/cloud-services/pull/130) and [operator console #129](https://github.com/cs2hvh/cloud-services/pull/129) have separate release paths. Coordinate both with the inference Worker, the hourly billing host and the shared database. A successful web deployment alone cannot certify the release.

## What to preserve

Before a release, retain the last verified application, admin and Worker build identifiers, the applied migration log, a tested PostgreSQL recovery point, and a timestamped export of pending VM operations, holds, meter intervals and charges. Capture provider inventory identifiers alongside their server and meter identities. Record the cutover time in UTC. Check whether a database restore would also require recovery of separately stored blobs, DNS, images or supplier-side resources.

The nine migrations add customer deletion protection, VM operation leases, membership and alerts, historical meter intervals, recovery intents, mobility operations, network records, volume allowances and a provisioning hold journal. These are additive. Data written after activation includes financial evidence. Do not drop the new tables to roll back a UI release. Use the exact version list in [the offline rehearsal](../../tests/integration/compute-release-rollback.cjs). Install and verify the hold functions before activating a worker that depends on them. Existing pre-journal reservations do not acquire retroactive receipts.

## Offline rehearsal

Run from the repository root. The rehearsal used Node 24.18.0, TypeScript 5.9.2 and an isolated `@electric-sql/pglite` 0.6.4. If tests use external dependency folders, put their `node_modules` paths on `NODE_PATH` for the test process. No service URLs, runtime credentials or production environment files are required.

```sh
node tests/integration/compute-release-rollback.cjs
node tests/integration/compute-release-pglite.cjs
node tests/integration/compute-history-pglite.cjs
node tests/integration/compute-mobility-pglite.cjs
node tests/integration/compute-release-cron.cjs
```

The rollback test creates a minimal legacy schema and a synthetic wallet. It injects a failure immediately before each transaction's commit, rolls back the failed file, compares schema and data, and then applies the original migration. It replays the release, restores the baseline data-directory image into a fresh engine, reapplies the release, and checks a second restart with a clone reservation outstanding. Replaying the release after application writes must preserve balances and existing interval boundaries. It also covers interrupted VM creation, rollback of a failed meter registration, and a lost acknowledgment after a successful credit. Journal checks include insufficient balance, duplicate submission, wrong owner, interrupted release, expiry at 74 versus 76 minutes and a wallet failure in a batch with a healthy wallet.

The history test verifies a historical hour after VM removal and runs the real charge function against deterministic price, discount and wallet fixtures. A repeated service-hour claim must leave one charge and one deduction. The scheduler test executes a full UTC day against an in-memory transport. Expect 288 operation checks, 24 catalog refreshes and four fleet reconciliations. A failed response must appear in the error stream.

These checks demonstrate transactional behavior in a disposable database. The schema fingerprint compares columns, functions, triggers, constraints and indexes. It does not check sequence counters or every grant. Sequence gaps can remain after a rollback. The fixtures do not simulate a complete production restore, concurrent external supplier operations, actual settlement, all past project migrations or real recovery time. A pre-release snapshot is a comparison point. Restoring it over a system that accepted later customer activity could erase valid payments, allocations and deletions.

## Outstanding holds

The provisioning journal debits the temporary hold and records it in one transaction. Use a read-only count to locate interruptions without exposing customer or provider identifiers.

```sql
select state, count(*) as records, min(created_at) as oldest, sum(amount) as total_usd
from public.compute_provision_holds
where state in ('held', 'review')
group by state;
```

Only `held` represents outstanding funds. A `review` receipt means the temporary credit has been returned and the provider outcome still needs evidence. Do not issue a second credit or recreate the VM. An interrupted create must be checked against the original operation, provider inventory, active meter and any completed service-hour rows.

The recovery function processes up to 50 holds older than 75 minutes per call. Its positive result counts newly returned holds. A result of `-1` means at least one wallet failed and other credits may have succeeded. Read individual receipts before taking action. A subsequent zero indicates no new returns in that call. It does not clear earlier review cases.

The operation endpoint intentionally returns HTTP 503 when funds were recovered or a wallet failed. Check the `holds.recovered` and `holds.failed` fields along with the other operation results. A recovery warning does not authorize manual repayment. The offline SQL rehearsal verifies a batch with one inaccessible wallet, 51 queued holds across two successful calls, and retry after a lost release acknowledgment. The ordinary provisioning adapter and scheduler both use the original hold identity.

## Stop conditions and response

| Symptom | First action | Evidence required to resume |
|---|---|---|
| Migration failure before commit | Pause the release. Confirm the database rolled back that file. Compare the preceding applied versions, definitions, constraints and grants. | Exact expected preceding schema and no unexpected financial movement. Repair drift before continuing at the failed file. |
| Changed schema but missing migration log | Stop automatic retries. Compare installed definitions with versioned SQL. | Document the actual installed state. Replay-safe creation cannot repair arbitrary incompatible pre-existing tables. |
| App, worker or admin regression | Freeze new VM mutations, drain in-flight work and keep operation evidence. Roll back only to compatible binaries. | Both web and operator paths honor leases, terminal billing cutoffs and existing deletion protections. A build predating these guards cannot safely accept mutations. |
| Billing mismatch or failed meter closure | Pause affected automatic collection, preserve the ledger, and compare each service ID, UTC hour, price interval and supplier record. | Confirmed absence or state at provider, nonbillable cutoff for removed VMs, and exactly one charge per eligible service-hour. Never replay an entire date range to fix an unknown gap. |
| Scheduler or Redis outage | Inspect the deployed Worker revision and operation responses. Check outstanding records and lease expiry. | Successful call and persisted result for every affected lane. A running timer, skipped lock, or HTTP response without a verified outcome is insufficient. |

## Recovery sequence

1. **Fence writes.** Stop accepting new mutations from both customer and operator clients. Pause affected jobs while preserving the ability to observe provider state. Record each outstanding request, active lease, last provider observation and latest successful billing hour. Avoid manual unlocks while requests might still be active.
2. **Restore in isolation.** Recover the database to a separate target and compare version history, schema, inventory, pending records, meter state and balances. Reconcile all confirmed external changes since the recovery point. Establish the precise recovery gap before any traffic switch.
3. **Reconcile operations.** Run read-only checks first. For interrupted creates, establish whether the provider ever accepted the request, whether a server row and active meter exist and whether the one-hour hold was returned. For mobility, use the persisted request and transition result. A lost reply alone never justifies repeating a create, clone, debit, refund or deletion. Preserve ambiguous cases for operator review.
4. **Reconcile accounting.** Check `billing.compute_history_start` and the service's interval history. A named replay before complete evidence, or an hour with conflicting payer or price inputs, needs review. See [billing and recovery](BILLING.md) for read-only checks and the scoped dry run. Confirm that both admin and customer paths close the same meter with no legacy lifetime debit.
5. **Resume in stages.** Restore one scheduler per lane, then limited operator access, then customer writes. Verify a disposable VM from quote to termination in an authorized non-production environment. Record the measured recovery duration, last consistent data time, unresolved cases and rollback owner.

The Worker dispatches VM operations at UTC minutes 02, 07, 12 and every five minutes thereafter. The catalog refresh also runs at minute 07. Inventory reconciliation runs at minute 15 every six hours. Its recovery pass waits at least 75 minutes for the normal provisioning worker, then checks leases and matching evidence. The host sweep at minute 10 processes the previous completed hour. Verify actual job receipts after the Worker and control plane have both rolled out.
