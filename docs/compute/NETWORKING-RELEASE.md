# Networking release and operator guide

The customer dashboard and the separately released operator panel share the existing VM ownership registry. No product is enabled by installing these migrations. Review provider eligibility and supplier costs before funding any customer or region.

## Entry points

| Customer dashboard | Public API | Purpose |
|---|---|---|
| `/dashboard/services/networking` | `/api/v1/networking/networks` | [Private networks](PRIVATE-NETWORKS.md), subnets, VLANs and interface routes |
| `/dashboard/services/networking/addresses` | `/api/v1/networking/addresses` | IP inventory and reverse DNS, additional IPv4, reserved IPv4, failover sharing and routed IPv6 |
| `/dashboard/services/firewall` | `/api/v1/networking/firewalls` | [Dedicated firewalls](FIREWALLS.md), rules, policy state and version history |
| `/dashboard/services/load-balancers` | `/api/v1/networking/load-balancers` | [Managed load balancers](LOAD-BALANCERS.md), listeners, backend selection and metrics |

Read the collection first. Address, network and firewall items are addressed by local server ID. Load balancers use their own UUID. For each item, use GET for detail and POST for a confirmed action. Create a load balancer with POST to its collection. The authenticated browser endpoints are under `/api/services/networking`. API clients use the documented bearer authentication and receive per-user rate limits. Check the generated OpenAPI file for command fields.

### Rollout order

1. Start with the [VM prerequisites](VM-PARITY.md). Retain a database recovery point. Rehearse the full sequence in an isolated environment.
2. Apply `20261224155500_network_address_products.sql`, `20261224161000_compute_load_balancers.sql` and `20261224162000_compute_network_admin.sql` in order. Confirm that ordinary users cannot read the registries or invoke the service-only functions directly. The last migration records operator decisions in the same transaction as their approval.
3. Coordinate customer and operator releases. Confirm every deletion and mobility path respects the network locks. Use the admin console at `/servers/networking` to inspect active resources, owner scope, existing allowances, regional quotas and approval history. Confirm the current name and customer on every grant. Never provision a funded slot from an unverified customer request.
4. Validate provider capabilities on disposable infrastructure before customer enablement. Verify primary public access, route selection, costs, health responses, certificate rotation and cleanup. The [VM rollback procedure](VM-ROLLBACK.md) also applies here. Disable new approvals before any rollback. Preserve binding rows and receipts while provider resources exist.

### Address management

Use the IP inventory for saved primary addresses and managed assignments. Select a VM for an independent check of the current addresses, gateways and transfer usage. A missing measurement is reported as unavailable. A missing or ambiguous owner, provider mapping, lease, or assignment blocks a write.

- `public_ipv4` and `private_ipv4` cover approved additional addresses on boot-profile VMs. The public primary is protected. Forward DNS must point at a public address before a matching reverse record can be set. Only an IPv4 reverse record can be reset.
- `reserved_ipv4` permits a new reservation with platform-managed ownership tags. Unassigned reservations still consume their funded slot. Unreserving an attached secondary converts it into a managed public IP and requires a free public allowance. Unreserving an unattached address is permanent. See [reserved IP behavior](https://techdocs.akamai.com/cloud-computing/docs/managing-reserved-ips).
- `ipv6_range` permits one approved /56 or /64. The server must own the route target. Configure individual addresses inside the guest. A shared or BGP-managed range cannot be released by this workflow.
- `ipv4_share` requires explicit operator verification that guest failover is ready. The source is a managed additional public IPv4. The receiver must have no conflicting shared addresses or routed blocks. The application does not configure the guest failover service. See [IP sharing requirements](https://techdocs.akamai.com/linode-api/reference/post-share-ips).
- A move requires an eligible destination with a free allowance of the same kind, under the same owner and region. Both machines must be stopped and their names must match. The server claims both leases in stable order. The source and destination remain protected against deletion or migration through an ambiguous response.

### Recovery and supported boundaries

For pending or review entries, compare the saved local identity and owner with current upstream state before resolving the record. Do not automatically submit a second paid create, address move, policy replacement or deletion. Treat errors after a request as potentially accepted. An HTTP 202 requires observation. Verify the outcome before removing any interlock. Never save or log TLS private keys, full provider responses or authentication headers.

The release uses one managed VPC per customer per region, a designated VM, /24 subnets within the managed address pool and one dedicated public firewall per eligible VM. VPC policies follow the [dedicated policy workflow](VPC-FIREWALL.md). It excludes automatic adoption of pre-existing infrastructure, shared or account-default firewall editing, provider-wide default changes, arbitrary CIDRs outside the managed pool, NAT gateway control, managed guest BGP configuration and premium UDP listeners. Basic listeners use TCP, HTTP and HTTPS with verified same-region private IPv4 endpoints. These products require funded allowances. No customer price or automatic retail debit was introduced.

### Offline checks

Run the networking and compute Vitest suites, including the UI tests, and these programs from the repository root with PGlite available.

- `node tests/integration/networking-addresses-pglite.cjs`
- `node tests/integration/compute-load-balancers-pglite.cjs`
- `node tests/integration/compute-network-admin-pglite.cjs`

Run `node tests/integration/compute-admin-networking.cjs` from the separate admin checkout. Use synthetic fixtures. These checks do not require a production database, real certificates, live VM credentials or supplier writes.
