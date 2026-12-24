# Managed load balancers

## Scope and prerequisites

The dashboard lives at `/dashboard/services/load-balancers`. A load balancer uses a Basic NodeBalancer in a single region with legacy, private IPv4 backend connectivity. Its public endpoint accepts TCP, HTTP or HTTPS traffic. An HTTPS listener terminates TLS at the balancer and forwards **unencrypted HTTP** on the private network. Use TCP passthrough if the application must terminate its own TLS. Review the [provider configuration options](https://techdocs.akamai.com/cloud-computing/docs/configuration-options-for-nodebalancers).

Apply [the migration](../../supabase/migrations/20261224161000_compute_load_balancers.sql) after the VM deletion protection, VM lease and network registry migrations. All VM mutation, deletion, mobility, IP release, network management and administrator paths must honor the same network interlocks before any region is funded. The legacy VM network handler must refuse operations on `lb_node` rows with `meta.managed_lb_id`. Confirm provider permissions for the region, firewall settings, managed balancers, VM identity and IP reads. Creation requires NodeBalancers in the region capabilities, healthy region status and no inherited default NodeBalancer firewall. Do not change shared account defaults to satisfy this check.

An operator controls `public.compute_load_balancer_allowances`. The primary key is `(owner_id, region)`. Only enable `platform_funded` with a positive `max_balancers` and a recorded `approved_by` after approving the upstream cost and regional quota. Customers cannot grant themselves funding. Missing or disabled allowances deny creation. Pending, active and review records consume slots. Removing funding stops new orders and does not delete, disable or stop provider billing for existing resources. This feature does not create a retail meter.

## Customer contract

Both dashboard endpoints are session authenticated. The shared `handleForOwner` entry point requires a separately authenticated and rate-limited server-side caller. Owner identity must come from the session or validated principal. Responses are private and non-cacheable. All resource IDs are local UUIDs apart from the app’s numeric VM IDs.

| Route | Behavior |
| --- | --- |
| GET `/api/services/networking/load-balancers` | Local inventory, saved listener and node counts, regional usage and remaining funded slots |
| POST same | Reserve a slot, create and verify one balancer, then return the confirmed summary |
| GET `/api/services/networking/load-balancers/{id}` | Verify the endpoint and every listener and node. Return current settings, status, monthly transfer in MB and eligible VM candidates |
| GET same with `?view=metrics` | Up to 288 observed connection, inbound and outbound samples per series since local creation, in Unix milliseconds |
| POST same | Submit one action against the last observed revision |

[Request schemas and response types](../../lib/services/networking/load-balancers/schema.ts) define field names and limits. Use JSON, `confirm: true` and, for changes, the current `revision`. Creation and update accept a display label and a connection throttle of 0–20. The provider label is generated from the UUID and stays stable when the customer renames the service.

- `listener.create` and `listener.update` support health checks, thresholds, passive checks, routing and HTTP stickiness. TCP uses its protocol default for stickiness. Protocol changes require another listener. A new HTTPS listener requires a current matching PEM certificate and unencrypted private key. Supply both to replace them, or leave both fields blank to retain them. The platform forwards the pair in memory to the provider. Never log request bodies, HTTP client errors, or certificate data. Only the public common name and fingerprint return in the listener details.
- `backend.add` takes an owned, same-region VM with an active managed private IPv4 binding. The service rechecks the endpoint under the VM lease. It accepts no customer-provided target IP or provider ID. `backend.update` changes the port, mode or weight. Drain before removing a backend if required. The same VM can serve several listeners on one balancer. One managed `lb_node` binding remains until the last such assignment is confirmed removed. Another pool, foreign VM, unverified IP, unrelated network record or unmanaged listener blocks adoption.
- `backend.remove` leaves the VM intact. `listener.delete` requires an empty listener and exact port. `delete` requires the exact display label, no listeners, no linked VMs and no firewall associations. A direct 404 and a complete empty generated-label lookup are both required before releasing the slot.

The legacy statistics API is [scheduled for retirement on June 30, 2027](https://techdocs.akamai.com/linode-api/reference/get-node-balancer-stats). Relative traffic charts avoid assuming units for the raw sample values. Missing statistics do not remove access to settings or monthly transfer. Migrate to the provider's observability API before the sunset.

## Failure recovery

Customer mutations are serialized by revision. The regional allowance row is locked before paid creation. A VM lease and a durable `lb_node` reservation precede any backend write. The service sends a single provider mutation, verifies the resulting scoped inventory, then commits the new mapping and VM association atomically. A definitive rejection rolls back the reservation. A timeout, lost response, inconsistent read or failed finalization can leave a pending or review record.

For each unresolved operation, inspect the local record, owner, region, timestamp, revision, pending action, previous inventory, network bindings and compute audit events. Match the provider balancer using the generated label (`lb-` plus the first 28 hex digits of the local ID), its managed-lb and owner tags, and region. For a backend verify the VM, managed private IP, generated node label, listener and actual endpoint. Do not adopt a similar-looking customer resource. If a listener update included TLS, use certificate metadata for verification and never request the key in support tickets.

Keep the quota and VM binding while evidence is incomplete. Do not resubmit writes or clear pending records based on age. Escalate to a database operator for a reviewed, revision-guarded correction of both parent inventory and VM association after independently confirming actual state. A VM lease expiring does not release the durable binding. There is no automatic retry or background replay.

## Local checks

The PostgreSQL fixture in `tests/integration/compute-load-balancers-pglite.cjs` runs the actual lease, network and balancer migrations in memory, uses the production handlers with a fake provider, and requires PGlite on the Node module path. Run `node tests/integration/compute-load-balancers-pglite.cjs` from the repository root. The dashboard fixture is `tests/components/load-balancers.test.tsx`. Neither test requires account access.
