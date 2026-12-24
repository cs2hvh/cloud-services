# Private networks

The customer dashboard at `/dashboard/services/networking` combines a regional inventory with verified controls for one selected VM. It uses the same registry, VM leases and operator-approved allowances as the VM networking tab. No extra migration is required for subnets. Deploy the VM networking prerequisites before enabling controls.

## Access and limits

- A regional VPC belongs to one account in one region. A designated VM manages it. Other approved VMs in the same account and region can join one of its subnets. The managing VM does not have to be attached.
- A VM must be stopped in the control plane and offline at the provider to change its configuration. Existing power, deletion and mobility checks remain in place. For a link to another VM's VPC, both VM leases must be acquired, and the parent mapping is checked again.
- A new workspace VPC uses a managed `10.89.0.0/16` pool, with one initial `10.89.N.0/24` subnet. Each additional /24 uses a distinct block number from 0 through 255. The original single-/24 VPCs continue to work. To expand one, detach its VPC links and explicitly confirm the change. There is no automatic expansion or shrink operation.
- Adding an instance interface requires a suitable default or a dedicated [VPC firewall](VPC-FIREWALL.md). The panel never submits a firewall exemption. The provider's final assignment must match. Legacy boot profiles retain their existing firewall behavior.
- The VLAN allowance contains a private group UUID chosen by the operator. The group is scoped by owner and region. Customers see a display fingerprint and select a host in `172.27.0.0/24`. The first attachment creates the VLAN. Leaving removes the managed adapter. The provider retires empty VLANs. During retirement a new join can be refused until the original label disappears.
- Readdressing requires a single managed private VPC address. Reordering requires an approved pair of secondary adapters on a legacy boot profile. The confirmed public route remains in place. No automatic NAT, public routing through the private adapter, external subnet adoption or changes to unmanaged network attachments are supported here.

## Dashboard API

Both reads require an authenticated owner. Only public-facing keys and summaries are returned. The regional inventory does not call provider APIs for the entire account.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/services/networking/networks` | Owner-scoped servers, registered VPCs, subnets, VLAN memberships and inclusion state. |
| GET | `/api/services/networking/networks/{id}` | Current interface inventory, VPC, route, firewall readiness and private adapter eligibility for a local VM. |
| POST | `/api/services/networking/networks/{id}` | One confirmed operation, or a non-mutating upgrade preview. |

The POST body includes the exact VM `name` and `acknowledged: true` for every write. A selection is the opaque `key` and `revision` returned by the current inventory. Labels contain 2–32 letters, digits or internal hyphens. Never send provider IDs.

| Action | Other input |
|---|---|
| `create_vpc` | Integer `block`, optional `label`, optional boolean `pool`. Explicit true reserves the /16. Omission preserves the original /24 format. |
| `expand_vpc` | VPC selection. |
| `rename_vpc` | VPC selection and `label`. |
| `add_subnet` | VPC selection, integer `block`, `label`. |
| `rename_subnet` | VPC selection, `subnet` local UUID and `label`. |
| `remove_subnet` | VPC selection and `subnet` local UUID. The subnet must be empty and secondary. |
| `attach_vpc` | VPC selection and optional `subnet` UUID. Without a selection the primary subnet is used. |
| `attach_vlan` | Integer `host` from 2 to 253. |
| `set_vpc_address` | VPC link selection, observed `current` IPv4 address and new `host` from 2 to 253. |
| `prefer_public` | VPC link selection. |
| `order_private` | VPC link selection, `first` of `vpc` or `vlan`, and VLAN `vlanKey` and `vlanRevision`. |
| `remove` | Selection of the owned resource and `kind` of `vpc`, `vpc_link` or `vlan`. Remove every VPC link and any secondary subnets before deleting the parent. |
| `preview` | No other fields. Returns the proposed public address and a confirmation token. |
| `upgrade` | The preview `token` and standard confirmation. Conversion is irreversible. |

## Operations and recovery

The parent VPC record keeps the primary subnet ID and CIDR already used by existing deployments. Additional subnet keys, names, address ranges and references are stored in that same record. The service checks the complete registered subnet list and all attached machines before changes. The provider response and final inventory are checked after edits. Unexpected topology, NAT gateways, external databases or load balancers prevent changes.

A definite refusal releases the reservation. Unconfirmed submissions or unverified follow-up writes remain pending or in review. Do not replay a timed-out request. Compare the registry row, audit event, current provider inventory and ownership links before resolving it. Do not delete a network or detach a foreign interface to force reconciliation.

Reference documentation covers the [VPC address pool](https://techdocs.akamai.com/linode-api/reference/post-vpc), [subnet creation](https://techdocs.akamai.com/linode-api/reference/post-vpc-subnet), and [empty VLAN retirement](https://techdocs.akamai.com/cloud-computing/docs/detach-a-vlan-from-a-compute-instance).

Run the private network tests alongside the existing VM networking, interface and VPC firewall suites. The tests use isolated provider and database adapters. They do not create infrastructure.
