# Dedicated VM firewalls

The customer inventory is at `/dashboard/services/firewall`. Use `/new` to select a VM or `/[id]` to manage its policy. The ID is the local server ID. A machine without a registered policy may have an operator-managed firewall. Inspect the machine before creating a new assignment.

## Operator setup

Use the existing service-only `public.compute_vm_network_allowances` row with `kind = 'firewall'`, the correct server and owner, and `included = true`. The minimum config is shown with documentation addresses below. Verify both the actual trusted management host and independent out-of-band recovery before granting access.

```json
{
  "management": "192.0.2.4/32",
  "port": 22,
  "recovery_verified": true
}
```

| Optional approval | Effect |
|---|---|
| `allow_disable: true` | The customer can temporarily disable a verified, dedicated policy. |
| `allow_open_inbound: true` | The customer can set the default inbound policy to allow. |
| `allow_restricted_outbound: true` | The customer can set the default outbound policy to drop. Protected outbound rules retain recovery, web, DNS, DHCP and time service paths. |
| `restore_revision` | Exact registry timestamp approved for reconnecting one detached, unchanged policy to its original legacy VM. The VM and firewall must have no other assignments. |

The first inbound rule always permits the verified management host and TCP port. Do not store passwords, tokens or SSH keys in the policy. A VPC interface has a distinct [dedicated policy workflow](VPC-FIREWALL.md). This editor covers an eligible VM with one legacy public boot profile or one modern public interface. Shared policies, account defaults, foreign devices and untracked policies are never edited here. No new billing entries or SQL tables are required.

## Request contract

The dashboard uses authenticated GET `/api/services/networking/firewalls` and GET or POST `/api/services/networking/firewalls/[id]`. The inventory reads only owner-scoped registry metadata. The detail handler verifies ownership and live assignment independently. User-specific responses are not cacheable. Mutations require both a stopped platform row and an offline provider VM.

A create request includes the exact VM name, explicit confirmation and a policy. Defaults and rule actions use `ACCEPT` or `DROP`. Network entries use literal IPv4 or IPv6 CIDR notation. A rule may specify a protocol keyword or an integer protocol number encoded as a string. TCP, UDP and SCTP support comma-separated ports and ranges. A blank ports field on an allowed protocol means all ports. Omit port matching on other protocols by sending an empty string. Outbound drops require specific IPv4 hosts and nonessential ports. Limits apply to the full policy including protected rules.

```json
{
  "action": "create",
  "name": "example-server",
  "acknowledged": true,
  "policy": {
    "name": "Web application",
    "inbound_policy": "DROP",
    "outbound_policy": "ACCEPT",
    "inbound": [{
      "label": "Public HTTPS",
      "protocol": "TCP",
      "ports": "443",
      "action": "ACCEPT",
      "networks": ["0.0.0.0/0", "::/0"]
    }],
    "outbound": []
  }
}
```

All other commands require the local `key` and exact `revision` from `machine.policy`. Use `update` with a full policy, `rollback` with a retained version number, or `enable`, `disable`, `restore`, `reapply` and `delete` without additional fields. The editor keeps up to ten previous customer snapshots per registered policy. Rollback creates a fresh version under current approvals. Changing only the display name keeps the upstream ownership label unchanged. Exported JSON contains the draft policy and user CIDRs only. Imported data is validated and stays a draft until confirmed.

## Recovery

Review the VM lock, assignment metadata, device membership, operator defaults and provider version before retrying. A timeout or conflicting after-write verification retains a review record and blocks automatic replay. Reapplication returns HTTP 202 because its outcome is asynchronous. Confirm completion in VM activity and allow the short lease to expire. Release a blocked inventory record only after reconciling its ownership, provider identity and actual rule state.

Source contracts are documented in the [firewall API](https://techdocs.akamai.com/linode-api/reference/get-firewall) and the [Akamai API schema](https://github.com/linode/linode-api-openapi/blob/b3f41f52cbaefa59d7b0140373b08d3a1de1a323/openapi.json).
