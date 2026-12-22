# Modern VM VPC firewall assignments

This applies to an eligible, stopped VM with an included `vpc` allowance in
`public.compute_vm_network_allowances`. The owner and local VM must match the
server record. The existing allowance and registry JSON fields are sufficient.
Keep other provider consoles idle during the operation because association
changes cannot be made conditional across independent clients.

## Options for operators

Use `config = {}` for the account's VPC interface default. The attach request
omits the firewall ID. If the provider rejects the request because no default
exists, the service returns a conflict and never retries without protection.

Alternatively, prepare an enabled firewall with approved VPC rules, no devices,
no assigned entities and no account default role. Set exactly four tags.

- `panel`
- `owner:<owner UUID>`
- `vm:<local servers.id>`
- `vm-vpc:<fresh binding UUID>`

Set only the following fields on that VM's included `vpc` allowance. Replace
the example values with the actual positive numeric policy ID and the same
UUID used in the last tag.

```json
{"firewall_id": 12345, "firewall_binding": "72547f04-b497-4af4-a330-a24257d99eae"}
```

The customer request remains `attach_vpc` with the network revision and VM
confirmation. A customer cannot select a firewall, supply an exemption or see
the binding. Legacy boot profiles retain their existing VM-wide policy model.

## Verification and recovery

1. The service verifies the stopped VM and scope, all default slots, policy
   tags and both membership records. It rechecks the live allowance and
   dedicated policy immediately before submission.
2. A successful assignment requires the observed secondary adapter and
   firewall to agree. The dedicated policy must have exactly one interface
   entity and one matching device under the correct parent VM.
3. Removal uses the original stored binding, even after the allowance is
   revoked. The service deletes only the adapter, checks the public route
   and verifies that the policy is unbound. The operator can reuse the same
   enabled firewall for this VM.
4. If confirmation fails after a provider write, inspect the registry's
   `review` record against provider inventory. Resolve the interface,
   assignment and device membership before retrying. Never use a negative
   firewall ID, change a shared/default policy, or clear a record to force
   another submission.
