# VM management and release checklist

**AhuraSense Cloud** · 22 December 2026 · Local work on web base `396b6e70` and two release patches against admin `d308c84a`

## Coverage

The pinned [Akamai OpenAPI specification](https://github.com/linode/linode-api-openapi/blob/b3f41f52cbaefa59d7b0140373b08d3a1de1a323/openapi.json) lists 64 HTTP method and path combinations under `/linode/instances`. The initial review found 17 direct calls. The checklist below now maps each combination to a local integration, sometimes as an internal verification step. This describes source coverage. It does not establish production availability, provider entitlement, support for every parameter, or that every call has run against a real account.

- **Provisioning and inventory.** Choose a fresh OS, reuse available configuration, or select an eligible backup. Confirm the plan, SSH access, region, backups, optional cloud-init, encryption, rate and temporary hold. The wizard checks service availability before reserving funds. Snapshot credentials are inherited on backup deployments. New VM deployments require a billing meter before they can report ready.
- **Fleet and team.** Fleet tools handles 1–12 power actions with individual results. A verified account ID can have viewer or operator access to a specific VM. Viewers see name, region and status in Shared inventory. Operators can also request power changes. Both clients check access on each operation. These grants confer no access to customer credentials, storage, console, deletion or billing. Ownership changes clear grants and alert settings.
- **Power and recovery.** A confirmed command returns a result. A pending response requires another status check. Reboots require a state transition. The background worker observes power state, and the six-hour reconciliation can repair compatible running/stopped mismatches. Deletion retains the inventory record on unconfirmed provider outcomes or unresolved meter cleanup.
- **Mobility.** Review in Settings on a stopped, encrypted, standalone server. Each clone, migration or generation upgrade requires an eligible target, a current quote, a new request UUID, the exact VM name and explicit acknowledgement. Reuse the same request UUID only for the same intent. A clone is separately billed and remains powered off. Active backups, private networking, user data, group membership and other attachments can make a VM ineligible. Resolve a review record before submitting another change.
- **Storage and networking.** Only resources tracked in the ownership registry are mutable. New chargeable extras require pre-approved, platform-funded allowances. Check provider costs and quotas before granting them. Detached and uncertain volumes consume capacity until verified release. See [storage operations](STORAGE-OPERATIONS.md) and [network configuration](../../lib/services/compute/providers/linode/network-registry.ts).
- **Monitoring.** The current chart normalizes CPU by core count. Prior UTC months show aggregate CPU as observed, including values above 100% on multicore VMs. Historical readings never update power state. Missing metrics, disabled collection and absent guest memory or uptime have explicit unavailable states. Use the ledger for billing, never chart samples. [Provider metric definitions](https://techdocs.akamai.com/linode-api/reference/linodes-and-metrics).
- **Alerts.** Subscriptions are per VM. The scheduler checks up to 30 due rules per pass, oldest first. CPU requires three recent measurements spanning at least ten minutes. CPU notifications are capped at one per UTC hour, transfer at one per UTC month, maintenance at one per scheduled start. In-app notices and receipts commit together. An administrator should monitor oldest check time and failed jobs.

## Release sequence

1. Rehearse on a disposable database. Review [VM billing and recovery](BILLING.md). Verify the deployed schema, functions, enabled provider features and token scopes. Keep the existing release available. No production action has been taken by this review.
2. Apply the nine migrations listed below in order. Rehearse the [rollback procedure](VM-ROLLBACK.md) before cutover. Use a coordinated maintenance period for customer and operator writes. A new operation must be refused when its required lock or ownership relation is missing. Do not enable deletion protection until every customer deletion handler enforces it.
3. Keep the hourly timer on the stable version for the cutover hour. Allow at least one full UTC hour of interval capture, then compare a scoped compute dry run with source events. Switch the sweep once. Never run two charging schedulers. Pre-installation hours or mixed-rate hours without a supported policy require review.
4. Release both web and admin apps. The separate admin checkout uses the teardown patch first and the operations patch second. Reset no user worktrees. Verify both apps use the same database, reject conflicting operations, and close the same meter without the extra legacy debit. Audit any historical operator deletions separately.
5. Publish the inference Worker separately. Verify the service-to-service authorization path, scheduler results, and a sample notification delivery. Confirm catalog, billing and recovery jobs finish. An active timer alone is insufficient.
6. Enable new deletion-protection opt-ins with `VM_DELETION_PROTECTION=on` only after draining old requests. Disabling new opt-ins preserves existing protection. Customer locks are separate from operator actions, suspension, rebuild and billing cleanup. Check the documented limits before raising service quotas.
7. With an approved provider test account and budget, verify create, resize, backup, in-place and new-server restore, console, stopped billing, rescue, clone, migration, storage, networking and cleanup. Confirm provider and DB state independently. Verify the cost report against supplier invoices. Do not roll back to an application that bypasses retained locks or replays already settled hours.

### Schema dependencies

1. [20261222142000_compute_customer_deletion_protection](../../supabase/migrations/20261222142000_compute_customer_deletion_protection.sql)
2. [20261222145900_compute_vm_mutation_locks](../../supabase/migrations/20261222145900_compute_vm_mutation_locks.sql)
3. [20261222145910_compute_vm_access_and_alerts](../../supabase/migrations/20261222145910_compute_vm_access_and_alerts.sql)
4. [20261222150001_compute_meter_intervals](../../supabase/migrations/20261222150001_compute_meter_intervals.sql)
5. [20261222150002_compute_recovery_intents](../../supabase/migrations/20261222150002_compute_recovery_intents.sql)
6. [20261222151001_compute_mobility](../../supabase/migrations/20261222151001_compute_mobility.sql)
7. [20261222152000_compute_vm_network_resources](../../supabase/migrations/20261222152000_compute_vm_network_resources.sql)
8. [20261222153000_compute_volume_allowances](../../supabase/migrations/20261222153000_compute_volume_allowances.sql)
9. [20261222160000_compute_provision_holds](../../supabase/migrations/20261222160000_compute_provision_holds.sql)

### Schedules and reconciliation

| Runner | UTC cadence | Expected evidence |
|---|---|---|
| Systemd `ahura-billing-sweep` | Hourly at :10 | Prior completed hour, eligible meter intervals, charges, arrears and a full-run receipt. A scoped repair skips unrelated inference settlement. |
| Inference Worker → `/api/internal/linode/sync` | Hourly at :07 | Fresh region, plan, availability and image catalogs. |
| Inference Worker → `/api/internal/linode/operations` | Every five minutes at :02, :07, :12 etc. | Alert checks, mobility outcomes, volume verification and hold recovery. Inspect all four summaries after HTTP 503, including holds returned for operator review. |
| Inference Worker → `/api/internal/linode/reconcile` | Every six hours at :15 | Inventory drift, stale power and recorded provisioning, resize and restore recovery. A stale request without evidence stays in review. |

### Interrupted deployments

For a VM create, the generated label, owner, request digest and one-hour hold commit together before calling the provider. After the meter opens, the release receipt and wallet credit commit together. A missing or denied reservation prevents a provider write. The service never automatically resubmits an uncertain provider request. Every five minutes, the operations task checks up to 50 pending holds older than 75 minutes. It returns the temporary funds independently of provider state and marks the result for operator review. Inspect the admin Servers page and match the label and owner against the VM inventory, meter and provider before any follow-up. A returned hold is never grounds to issue a second credit.

### Network operations

Follow the [dedicated VPC firewall procedure](VPC-FIREWALL.md) if the account has no approved default. The service-only allowance records specify included features per owner and local VM. Use a unique group for a private VLAN. A VPC can be shared only across eligible servers belonging to the same owner and region. Configure verified recovery access and a trusted management /32 before offering a dedicated firewall. Backend registration requires a pre-approved existing listener. Resource creation and deletion are distinct actions. A missing provider confirmation leaves an operator review record, and unresolved associations prevent VM deletion or migration.

For a detached dedicated firewall, an operator can authorize one repair by setting `restore_revision` on that machine's firewall allowance to the exact current registry revision. Verify no concurrent changes through any other provider console. The flow checks a stopped legacy VM, single public configuration, matching ownership markers, policy version, recovery rule, no other assigned policy and no devices on the policy. It rechecks before assigning that single policy and verifies membership afterward. The provider's replacement API has no conditional update across external consoles. No arbitrary policy IDs are accepted.

### Verification

The web and operator components are separate deployments. Review the [public API document](../../public/openapi.json) after regenerating it. Run the compute unit, integration and component suites, both root and Worker TypeScript checks, and the Worker tests. The following scripts require the `@electric-sql/pglite` package and run only in disposable databases.

- [Release schema, leases, roles, alert delivery and interlocks](../../tests/integration/compute-release-pglite.cjs)
- [Hourly intervals, recovery and duplicate billing prevention](../../tests/integration/compute-history-pglite.cjs)
- [Mobility holds, replay and settlement](../../tests/integration/compute-mobility-pglite.cjs)


## Instance operation checklist

The [published OpenAPI file, version 4.229.1](https://github.com/linode/linode-api-openapi/blob/b3f41f52cbaefa59d7b0140373b08d3a1de1a323/openapi.json) defines this list. All paths are relative to `/linode/instances`. `{vm}` is the upstream VM ID. Links show local source coverage, including partial implementations. Several operations are deliberately restricted to verified, platform-managed resources. Check regional and account availability before offering each option.

### Inventory and lifecycle

| Provider operation | Implementation | Customer or operator outcome |
|---|---|---|
| `POST /` | [create](../../lib/services/compute/providers/linode/create.ts) | Provision with an OS, selected SSH keys, cloud-init or an eligible backup. Check quote, capacity, provider image, region and meter registration. |
| `GET /` | [reconcile](../../lib/services/linode/reconcile.ts) | Inventory is scoped to the customer by our platform. Operators reconcile provider IDs, billing and power status. |
| `GET /{vm}` | [lifecycle](../../lib/services/compute/providers/linode/lifecycle.ts) | Observe live state for operations and settings. Use a durable workflow to recover all interrupted actions. |
| `PUT /{vm}` | [management](../../lib/services/compute/providers/linode/management.ts) | Tags, watchdog, maintenance policy and backup schedule. Preserve platform ownership tags. |
| `DELETE /{vm}` | [lifecycle](../../lib/services/compute/providers/linode/lifecycle.ts) | Confirm upstream removal before data cleanup. Keep failed settlement traceable. Customer-only protection requires rollout. |

### Backups

| Provider operation | Implementation | Customer or operator outcome |
|---|---|---|
| `POST /{vm}/backups` | [ops](../../lib/services/compute/providers/linode/ops.ts) | Require explicit confirmation before replacing a snapshot. |
| `GET /{vm}/backups` | [ops](../../lib/services/compute/providers/linode/ops.ts) | Check restore eligibility and completed backup details. |
| `POST /{vm}/backups/cancel` | [flows](../../lib/services/compute/providers/linode/flows.ts) | Verify the stored add-on rate before removing the subscription. |
| `POST /{vm}/backups/enable` | [flows](../../lib/services/compute/providers/linode/flows.ts) | Reject an unverified add-on price and preserve the base rate. |
| `GET /{vm}/backups/{backupId}` | [ops](../../lib/services/compute/providers/linode/ops.ts) | Verify a completed restore point against the owned source VM before overwrite. |
| `POST /{vm}/backups/{backupId}/restore` | [flows](../../lib/services/compute/providers/linode/flows.ts) | Confirm in-place restore by name. Creating a second server from a backup uses the create endpoint. |

### Boot and cloning

| Provider operation | Implementation | Customer or operator outcome |
|---|---|---|
| `POST /{vm}/boot` | [power](../../lib/services/compute/providers/linode/power.ts) | Observe boot state. A stopped machine can also start from a supported boot profile. |
| `POST /{vm}/clone` | [mobility](../../lib/services/compute/providers/linode/mobility.ts) | Clone a verified, stopped, encrypted standalone VM. A clone is separately billed and remains stopped. |

### Configuration profiles

| Provider operation | Implementation | Customer or operator outcome |
|---|---|---|
| `POST /{vm}/configs` | [storage-actions](../../lib/services/compute/providers/linode/storage-actions.ts) | Create a supported legacy boot profile with selected disks and kernel. |
| `GET /{vm}/configs` | [storage](../../lib/services/compute/providers/linode/storage.ts) | List profiles and attached devices with compatibility flags. |
| `GET /{vm}/configs/{configId}` | [storage](../../lib/services/compute/providers/linode/storage.ts) | Inspect verified device assignments and profile timestamps. |
| `PUT /{vm}/configs/{configId}` | [storage-actions](../../lib/services/compute/providers/linode/storage-actions.ts) | Edit a supported boot profile, root device and kernel. |
| `DELETE /{vm}/configs/{configId}` | [storage-actions](../../lib/services/compute/providers/linode/storage-actions.ts) | Remove an eligible profile without deleting the last supported boot option. |

### Legacy network profiles

| Provider operation | Implementation | Customer or operator outcome |
|---|---|---|
| `POST /{vm}/configs/{configId}/interfaces` | [network-links](../../lib/services/compute/providers/linode/network-links.ts) | Add an approved secondary VPC or VLAN adapter to an eligible legacy boot profile. |
| `GET /{vm}/configs/{configId}/interfaces` | [interfaces](../../lib/services/compute/providers/linode/interfaces.ts) | Compare embedded legacy interfaces with current per-profile lists. |
| `POST /{vm}/configs/{configId}/interfaces/order` | [network-updates](../../lib/services/compute/providers/linode/network-updates.ts) | Swap managed private adapter slots without moving the public route. |
| `GET /{vm}/configs/{configId}/interfaces/{interfaceId}` | [interfaces](../../lib/services/compute/providers/linode/interfaces.ts) | Verify individual profile interfaces against the VM and profile. |
| `PUT /{vm}/configs/{configId}/interfaces/{interfaceId}` | [network-updates](../../lib/services/compute/providers/linode/network-updates.ts) | Update the secondary VPC address or prefer the verified public adapter. |
| `DELETE /{vm}/configs/{configId}/interfaces/{interfaceId}` | [network-links](../../lib/services/compute/providers/linode/network-links.ts) | Remove a registered secondary interface after confirming its identity. |

### Disks

| Provider operation | Implementation | Customer or operator outcome |
|---|---|---|
| `POST /{vm}/disks` | [storage-actions](../../lib/services/compute/providers/linode/storage-actions.ts) | Allocate a local disk in free space. |
| `GET /{vm}/disks` | [storage](../../lib/services/compute/providers/linode/storage.ts) | List local disks, sizes, encryption and allowed actions. |
| `GET /{vm}/disks/{diskId}` | [storage](../../lib/services/compute/providers/linode/storage.ts) | Resolve current disk and referencing profiles from an owned inventory before reading details. |
| `PUT /{vm}/disks/{diskId}` | [storage-actions](../../lib/services/compute/providers/linode/storage-actions.ts) | Rename a disk on a stopped VM. |
| `DELETE /{vm}/disks/{diskId}` | [storage-actions](../../lib/services/compute/providers/linode/storage-actions.ts) | Require matching label, verified detach state, other disks and explicit approval. |
| `POST /{vm}/disks/{diskId}/clone` | [storage-actions](../../lib/services/compute/providers/linode/storage-actions.ts) | Check disk count and available capacity before duplication. |
| `POST /{vm}/disks/{diskId}/password` | [storage-actions](../../lib/services/compute/providers/linode/storage-actions.ts) | Reset the password on an eligible, stopped local system disk with explicit approval. |
| `POST /{vm}/disks/{diskId}/resize` | [storage-actions](../../lib/services/compute/providers/linode/storage-actions.ts) | Grow a supported filesystem. Shrinking is deliberately excluded. |

### VM firewalls

| Provider operation | Implementation | Customer or operator outcome |
|---|---|---|
| `GET /{vm}/firewalls` | [firewall](../../lib/services/compute/providers/linode/firewall.ts) | Inspect defaults and rule coverage. Rule details require verified dedicated ownership. |
| `PUT /{vm}/firewalls` | [firewall-actions](../../lib/services/compute/providers/linode/firewall-actions.ts) | Restore one detached policy to an empty assignment only. Requires operator approval tied to the registry revision and an unchanged recovery rule. No arbitrary policy replacement. |
| `POST /{vm}/firewalls/apply` | [firewall-actions](../../lib/services/compute/providers/linode/firewall-actions.ts) | Request reapplication of the assigned dedicated firewall. Verify the asynchronous result in activity. |

### Network interfaces

| Provider operation | Implementation | Customer or operator outcome |
|---|---|---|
| `POST /{vm}/interfaces` | [network-links](../../lib/services/compute/providers/linode/network-links.ts) | Add a managed VPC or VLAN interface on an eligible server. |
| `GET /{vm}/interfaces` | [interfaces](../../lib/services/compute/providers/linode/interfaces.ts) | Inspect network interfaces or legacy profile bindings. |
| `GET /{vm}/interfaces/history` | [interfaces](../../lib/services/compute/providers/linode/interfaces.ts) | Conditional history for supported interfaces using the provider beta API. |
| `GET /{vm}/interfaces/settings` | [interfaces](../../lib/services/compute/providers/linode/interfaces.ts) | Display default route eligibility for current interfaces. |
| `PUT /{vm}/interfaces/settings` | [network-updates](../../lib/services/compute/providers/linode/network-updates.ts) | Pin the existing public path where eligible. Leave unrelated routes alone. |
| `GET /{vm}/interfaces/{interfaceId}` | [interfaces](../../lib/services/compute/providers/linode/interfaces.ts) | Individually verify interface MAC, purpose and addressing where possible. |
| `PUT /{vm}/interfaces/{interfaceId}` | [network-updates](../../lib/services/compute/providers/linode/network-updates.ts) | Update a managed secondary VPC adapter. Recreate immutable VLAN adapters instead. |
| `DELETE /{vm}/interfaces/{interfaceId}` | [network-links](../../lib/services/compute/providers/linode/network-links.ts) | Confirm that a managed secondary adapter was removed. |
| `GET /{vm}/interfaces/{interfaceId}/firewalls` | [interfaces](../../lib/services/compute/providers/linode/interfaces.ts) | Check per-interface policy associations without exposing account-wide policy labels or unrelated devices. |

### IP addresses

| Provider operation | Implementation | Customer or operator outcome |
|---|---|---|
| `POST /{vm}/ips` | [network-addresses](../../lib/services/compute/providers/linode/network-addresses.ts) | Allocate an included secondary public or private IPv4 on supported networks. |
| `GET /{vm}/ips` | [network](../../lib/services/compute/providers/linode/network.ts) | Observed assigned IPs including available VPC and routed data. No synthetic addresses. |
| `GET /{vm}/ips/{address}` | [management](../../lib/services/compute/providers/linode/management.ts) | Re-read the individual public address and VM assignment before changing reverse DNS. |
| `PUT /{vm}/ips/{address}` | [management](../../lib/services/compute/providers/linode/management.ts) | Change a verified public reverse DNS record. Default reset is IPv4 only. |
| `DELETE /{vm}/ips/{address}` | [network-addresses](../../lib/services/compute/providers/linode/network-addresses.ts) | Release only an approved non-primary address after checking dependencies. |

### Operations and recovery

| Provider operation | Implementation | Customer or operator outcome |
|---|---|---|
| `POST /{vm}/migrate` | [mobility](../../lib/services/compute/providers/linode/mobility.ts) | Migrate eligible machines after confirming downtime, IP impact and destination price. |
| `POST /{vm}/mutate` | [mobility](../../lib/services/compute/providers/linode/mobility.ts) | Upgrade to a verified eligible plan successor. |
| `GET /{vm}/nodebalancers` | [network-addresses](../../lib/services/compute/providers/linode/network-addresses.ts) | Inspect VM associations and manage a backend on an operator-approved existing listener. |
| `POST /{vm}/password` | [ops](../../lib/services/compute/providers/linode/ops.ts) | Reset the server root password. Verify the power sequence on a disposable VM. |
| `POST /{vm}/reboot` | [power](../../lib/services/compute/providers/linode/power.ts) | Require evidence of a restart before reporting completion. Otherwise show pending. |
| `POST /{vm}/rebuild` | [ops](../../lib/services/compute/providers/linode/ops.ts) | Reinstall from a selected image with explicit confirmation. |
| `POST /{vm}/rescue` | [storage-actions](../../lib/services/compute/providers/linode/storage-actions.ts) | Boot recovery with explicitly selected local disks, acknowledgement and observed power status. |
| `POST /{vm}/resize` | [flows](../../lib/services/compute/providers/linode/flows.ts) | Require requested type and settled power. Include backup pricing in the quote and persisted target rate. |
| `POST /{vm}/shutdown` | [power](../../lib/services/compute/providers/linode/power.ts) | Use verified power state and explain continued allocation charges. |

### Usage and monitoring

| Provider operation | Implementation | Customer or operator outcome |
|---|---|---|
| `GET /{vm}/stats` | [stats](../../lib/services/compute/providers/linode/stats.ts) | Align timestamped samples, normalize legacy CPU readings per vCPU, show observed IPv4 and IPv6 traffic and disk blocks. |
| `GET /{vm}/stats/{year}/{month}` | [metrics-history](../../lib/services/compute/providers/linode/metrics-history.ts) | Prior UTC month charts and CSV within the supported retention and VM lifetime. |
| `GET /{vm}/transfer` | [network](../../lib/services/compute/providers/linode/network.ts) | Current instance usage. Exclude shared account quota and overage. |
| `GET /{vm}/transfer/{year}/{month}` | [management](../../lib/services/compute/providers/linode/management.ts) | Historical monthly inbound, outbound and total byte counts. |

### Network and storage

| Provider operation | Implementation | Customer or operator outcome |
|---|---|---|
| `POST /{vm}/upgrade-interfaces` | [network-links](../../lib/services/compute/providers/linode/network-links.ts) | Require a fresh dry-run preview of the existing public network before an irreversible conversion. |
| `GET /{vm}/volumes` | [storage](../../lib/services/compute/providers/linode/storage.ts) | Inspect and manage verified platform-funded regional block volumes through a durable allocation ledger. |
