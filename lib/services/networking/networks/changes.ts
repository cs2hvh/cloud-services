import { verifyVpc } from "@/lib/services/compute/providers/linode/network-links";
import { allowance, check, objects, owned, positive, read } from "@/lib/services/compute/providers/linode/network-registry";
import type { Context, Plan, Raw } from "@/lib/services/compute/providers/linode/network-registry";
import { cidr, matchVpc, pool, providerLabel } from "./shape";

type Command = { key: string; revision: string } & (
  | { action: "expand_vpc" }
  | { action: "rename_vpc"; label: string }
  | { action: "add_subnet"; block: number; label: string }
  | { action: "rename_subnet"; subnet: string; label: string }
  | { action: "remove_subnet"; subnet: string }
);

// Every subnet belongs to its parent registry row. The caller has the parent
// VM's lease, even for a subnet with no attached VM. execute() claims its
// revision and fences ambiguous writes before another link can be added.
export async function planVpcChange(ctx: Context, key: string, cmd: Command): Promise<Plan> {
  const previous = owned(ctx, "vpc", cmd);
  if (cmd.action !== "remove_subnet") allowance(ctx, "vpc");
  const { inventory, links, vpc } = await verifyVpc(ctx, previous);
  const reference = String(positive(Number(previous.provider_ref)));
  const parent = "/vpcs/" + reference;
  const meta: Raw = { ...previous.meta };
  const children = inventory.slice(1).map(({ id, key, name, cidr }) => ({ id, key, name, cidr }));
  let path = parent;
  let method: Plan["method"] = "PUT";
  let body: Raw | undefined;
  if (cmd.action === "expand_vpc") {
    check(!meta.pool && !links.length && objects(vpc.ipv4)[0]?.range === meta.cidr,
      "Detach all VPC interfaces before expanding a single-subnet address pool.");
    meta.pool = pool;
    body = { ipv4: [{ range: pool }] };
  } else if (cmd.action === "rename_vpc") {
    check(cmd.label !== meta.name, "Choose a different VPC name.");
    meta.name = cmd.label;
    body = { label: providerLabel(previous.id, cmd.label) };
  } else if (cmd.action === "add_subnet") {
    check(meta.pool === pool, "Expand the VPC address pool before adding subnets.");
    check(!inventory.some(entry => entry.cidr === cidr(cmd.block)), "This subnet overlaps an existing subnet.");
    check(!inventory.some(entry => (entry.name ?? "Primary").toLowerCase() === cmd.label.toLowerCase()),
      "Choose a distinct subnet name.");
    path += "/subnets";
    method = "POST";
    body = { label: providerLabel(key, cmd.label), ipv4: cidr(cmd.block) };
  } else {
    const selected = inventory.find(entry => entry.key === cmd.subnet);
    check(selected, "This subnet is no longer registered.");
    path += "/subnets/" + selected.id;
    if (cmd.action === "rename_subnet") {
      check(!inventory.some(entry => (entry.name ?? "Primary").toLowerCase() === cmd.label.toLowerCase()),
        "Choose a distinct subnet name.");
      if (selected.key === previous.id) meta.primaryName = cmd.label;
      else meta.children = children.map(row => row.key === selected.key ? { ...row, name: cmd.label } : row);
      body = { label: providerLabel(selected.key, cmd.label) };
    } else {
      check(selected.key !== previous.id, "The primary subnet is removed with its VPC.");
      check(!selected.members.length, "Detach every server from this subnet before removing it.");
      method = "DELETE";
      meta.children = children.filter(row => row.key !== selected.key);
    }
  }

  return {
    kind: "vpc", path, method, body, previous, meta,
    async verify(response) {
      if (cmd.action === "add_subnet") {
        const id = positive(response.id);
        check(response.label === body?.label && response.ipv4 === body?.ipv4 &&
          (response.vpc_id == null || response.vpc_id === Number(reference)), "Unexpected subnet assignment.");
        meta.children = [...children, { key, id, cidr: cidr(cmd.block), name: cmd.label }];
      }
      // Do not trust the mutation response as proof of the final topology.
      matchVpc(await read(parent), { ...previous, meta }, links);
      return { reference, meta };
    },
  };
}
