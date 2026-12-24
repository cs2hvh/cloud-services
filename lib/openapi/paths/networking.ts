import type { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { z } from "@/lib/openapi/init";
import { ErrorResponseSchema } from "@/lib/openapi/schemas/common";
import { addressCommand } from "@/lib/services/networking/addresses/schema";
import { firewallCommand, policySchema } from "@/lib/services/networking/firewalls/policy";
import { createLoadBalancer, loadBalancerCommand } from "@/lib/services/networking/load-balancers/schema";
import { networkChange } from "@/lib/services/compute/providers/linode/network-handler";

const key = z.string().uuid();
const vm = z.number().int().positive();
const label = z.string();
const object = z.object({}).passthrough();
const machine = z.object({id:vm, name:label, region:label, status:label});
const address = z.object({key, revision:label, kind:label, state:label, address:label.nullable()});
const ipInventory = machine.extend({primary:label.nullable(), included:z.array(label), resources:z.array(address)});
const firewallMachine = machine.extend({ included:z.boolean(), policy:z.object({
  key, revision:label, name:label, version:z.number().nullable(), state:label, enabled:z.boolean(),
  inbound:z.number(), outbound:z.number(), target:label,
}).nullable() });
const summary = z.object({id:key, label, region:label, revision:key, state:label, created_at:label,
  client_conn_throttle:z.number(), listener_count:z.number(), backend_count:z.number()});
const point = z.array(z.number()).length(2);
const confirmed = z.object({confirmed:z.boolean(), pending:z.boolean().optional()});
const tagged = (value: z.ZodTypeAny) => ({ "application/json": { schema: z.object({data:value}) } });
const errors = Object.fromEntries([400,401,403,404,409,422,429,502,503].map(status => [status, {
  description: status === 409 ? "State or revision changed. Read the resource again." : "Request declined or not confirmed.",
  content: { "application/json": { schema:ErrorResponseSchema } },
}]));

// Keep the standalone API limited to private networks. The older VM route
// also accepts address, firewall and operator-provisioned backend commands.
const privateChanges = networkChange.options.filter(option =>
  ["preview","upgrade","create_vpc","attach_vpc","attach_vlan","set_vpc_address","order_private",
    "prefer_public","expand_vpc","rename_vpc","add_subnet","rename_subnet","remove_subnet"].includes(option.shape.action.value));
const privateCommand = z.union([
  z.object({action:z.literal("remove"), kind:z.enum(["vpc","vpc_link","vlan"]), key,
    revision:label, name:label, acknowledged:z.literal(true)}).strict(), privateChanges[0], ...privateChanges.slice(1),
]);

export function registerNetworkingPaths(registry: OpenAPIRegistry) {
  function register(
    resource: string, title: string, list: z.ZodTypeAny, detail: z.ZodTypeAny, body: z.ZodTypeAny,
    instructions: string, result: z.ZodTypeAny = confirmed,
  ) {
    const lb = resource === "load-balancers";
    const path = "/api/v1/networking/" + resource;
    const common = { tags:["Networking"], security:[{bearerAuth:[]}] };
    const params = z.object({ id:lb ? key : vm.openapi({description:"Local virtual machine ID"}) });
    const get = { description: "Owner-scoped inventory.", content: tagged(list) };
    registry.registerPath({ ...common, method:"get", path, summary:"List " + title, responses:{...errors,200:get} });
    if (lb) registry.registerPath({
      ...common, method:"post", path, summary:"Create a load balancer",
      description:"Requires a funded allowance and capacity in the selected region.",
      request:{body:{ required:true, content:{ "application/json": {schema:createLoadBalancer} }}},
      responses:{...errors,201:{description:"Created", content:tagged(z.object({balancer:summary}))}},
    });
    registry.registerPath({
      ...common, method:"get", path:path + "/{id}", summary:"Inspect " + title,
      description:lb ? "Use the local load balancer UUID. Set view=metrics for recent samples." : "Use the local VM ID to read verified state before a change.",
      request:{params, ...(lb && {query:z.object({view:z.literal("metrics").optional()})})},
      responses:{...errors,200:{description:"Detail",content:tagged(detail)}},
    });
    registry.registerPath({
      ...common, method:"post", path:path + "/{id}", summary:"Manage " + title,
      description:instructions + " When a change cannot be confirmed, refresh before retrying. Pending and review records block conflicting updates.",
      request:{params,body:{ required:true, content:{ "application/json": {schema:body} }}},
      responses:{...errors,200:{description:"Change confirmed or preview generated",content:tagged(result)},
        ...(resource === "firewalls" && {202:{description:"Provider verification pending",content:tagged(confirmed)}})},
    });
  }
  register("addresses", "IP addresses", z.object({machines:z.array(ipInventory)}),
    ipInventory.extend({ stopped:z.boolean(), legacy:z.boolean(), pending:z.boolean(), observed_at:label,
      prefix:z.number().nullable(), transfer_used_bytes:z.number().nullable(), resources:z.array(address.extend({ attached:z.boolean() })),
      addresses:z.array(z.object({address:label, family:label, scope:label, prefix:z.number().nullable(),
        gateway:label.nullable(), reverse_dns:label.nullable()})).nullable() }),
    addressCommand, "Confirm the exact server name. Use the returned key and revision for managed products. Moves and sharing require both names and stopped servers with approved allowances in the same region.");
  register("networks", "private networks", z.object({servers:z.array(object),networks:z.array(object),incomplete:z.boolean(),observedAt:label}),
    z.object({serverId:vm,name:label,region:label,legacy:z.boolean(),network:object.nullable(),observedAt:label}).passthrough(),
    privateCommand, "Use the current network key and revision. Stop the server before editing VPCs, VLANs or interfaces.",
    z.union([confirmed,z.object({token:label,ip:label})]));
  register("firewalls", "firewalls", z.object({machines:z.array(firewallMachine)}),
    z.object({machine:firewallMachine,policy:policySchema.nullable(),capabilities:object,
      history:z.array(z.object({version:z.number(),updated:label,policy:policySchema})),verified:z.boolean(),
      stopped:z.boolean(),restore:z.boolean(),target:label.nullable(),blocked:label.nullable()}),
    firewallCommand, "Use the server name and policy revision. Management access and recovery rules are preserved by the platform.");
  register("load-balancers", "load balancers", z.object({items:z.array(summary),allowances:z.array(z.object({
    region:label,max_balancers:z.number(),used:z.number(),available:z.number(),
  }))}), z.union([
    z.object({balancer:summary,frontend:object.nullable(),listeners:z.array(object),candidates:z.array(object),observed_at:label.nullable()}),
    z.object({connections:z.array(point),inbound:z.array(point),outbound:z.array(point)}),
  ]), loadBalancerCommand, "Send the latest revision and explicit confirmation. TLS certificate and private key inputs are write-only. Backend IDs refer to managed same-region VMs.",
    z.union([z.object({balancer:summary}),z.object({id:key,deleted:z.literal(true)})]));
}
