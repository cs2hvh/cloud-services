import { randomUUID, X509Certificate } from "node:crypto";
import { LinodeClient } from "@/lib/services/linode/client";
import { acquireVmMutation, type VmLease } from "@/lib/services/compute/mutation-lock";
import { AuditLogService } from "@/lib/audit";
import { check, id, LBError, summary, type Raw, type RecordRow } from "./model";
import { key, type Command, type Create, type Listener } from "./schema";
import { inventory, load, targets, verifyTarget, type Context, type Target } from "./inventory";
import { checkCreation, list, listenerPayload, nodeLabel, providerLabel, snapshot, tags, url } from "./provider";

type Plan = {
  path: string; method: "POST" | "PUT" | "DELETE"; body?: Raw;
  verify: (response: Raw, next: RecordRow) => Promise<void>;
};
const uncertain = () => new LBError(502, "The change could not be confirmed. Refresh the load balancer and contact support before trying again.");
const conflict = "The resource changed or another operation is pending. Refresh to continue.";

async function audit(ctx: Context, row: RecordRow, action: string, outcome: string, vm?: Target) {
  await AuditLogService.create({
    user_id: ctx.owner, user_role: "user", service_type: "compute", service_id: row.id,
    action: action === "create" ? "create" : action === "delete" ? "delete" : "update",
    metadata: { operation: "load_balancer." + action, outcome, region: row.region, server_id: vm?.id },
  }).catch(() => {});
}

async function finish(ctx: Context, row: RecordRow, result: "applied" | "review" | "rejected") {
  const {data,error} = await ctx.db.rpc("finish_compute_load_balancer", {
    p_owner: ctx.owner, p_id: row.id, p_revision: row.revision, p_result: result,
    p_provider: row.provider_id, p_label: row.label, p_throttle: row.client_conn_throttle,
    p_inventory: row.inventory,
  });
  return !error && data === true;
}

// A durable claim always precedes dispatch. Never retry an ambiguous write,
// including PUT/DELETE. Only an explicit client rejection can roll it back.
async function dispatch(ctx: Context, row: RecordRow, plan: Plan, action: string, target?: Target, lease?: VmLease) {
  const next = structuredClone(row);
  let replied = false;
  try {
    const response = await LinodeClient.request<Raw>(plan.method, plan.path, plan.body,
      { retry: false, timeout: 20_000 });
    replied = true;
    await plan.verify(response, next);
    check(await finish(ctx, next, "applied"));
  } catch (e) {
    const status = (e as { status?: number })?.status;
    const rejected = !replied && status != null && [400, 401, 403, 409, 422, 429].includes(status);
    const saved = await finish(ctx, row, rejected ? "rejected" : "review").catch(() => false);
    await audit(ctx, row, action, rejected && saved ? "rejected" : "review", target);
    if (!rejected || !saved) throw uncertain();
    await lease?.release();
    throw new LBError(409, "Request declined. Check the selected options, resource state and regional availability.");
  }
  await lease?.release();
  await audit(ctx, next, action, "confirmed", target);
  return action === "delete" ? { id: row.id, deleted: true } : { balancer: summary({ ...next, state: "active" }) };
}

export async function create(ctx: Context, input: Create) {
  const { allowances } = await inventory(ctx);
  check(allowances.some(a => a.region === input.region && a.available > 0),
    "A funded allowance with an available slot in this region is required.");
  await checkCreation(input.region);
  const {data,error} = await ctx.db.rpc("reserve_compute_load_balancer", {
    p_owner: ctx.owner, p_label: input.label, p_region: input.region, p_throttle: input.client_conn_throttle,
  });
  if (error) throw new LBError(503, "Could not verify the regional reservation.");
  check(key.safeParse(data).success, "No slot available or the label is already taken.");
  const row = await load(ctx, data);
  check(row.state === "pending" && row.provider_id === null && row.region === input.region &&
    row.label === input.label && row.client_conn_throttle === input.client_conn_throttle);
  return dispatch(ctx, row, {
    method: "POST", path: "/nodebalancers",
    body: { label: providerLabel(row.id), region: row.region, type: "common",
      backend_connectivity: "legacy", tags: tags(row), client_conn_throttle: input.client_conn_throttle },
    async verify(response, next) {
      next.provider_id = id(response?.id);
      await snapshot(next);
    },
  }, "create");
}

async function confirmDeleted(row: RecordRow) {
  try {
    await LinodeClient.request("GET", url(row), undefined, { retry: false, timeout: 7500 });
    throw uncertain();
  } catch (err) {
    const e = err as {code?: string; status?: number};
    if (e?.code !== "NOT_FOUND" || e.status !== 404) throw uncertain();
  }
  const page = await LinodeClient.request<Raw>("GET", "/nodebalancers", undefined, {
    headers: { "X-Filter": JSON.stringify({ label: providerLabel(row.id) }) }, retry: false, timeout: 7500,
  });
  check(page?.page === 1 && (page.pages === 0 || page.pages === 1) &&
    page.results === 0 && Array.isArray(page.data) && !page.data.length);
}

function prepare(row: RecordRow, cmd: Command, live: Listener[], target?: Target): Plan {
  const base = url(row);
  if (cmd.action === "update") {
    return {
      method: "PUT", path: base, body: { client_conn_throttle: cmd.client_conn_throttle },
      async verify(_, next) {
        next.label = cmd.label;
        next.client_conn_throttle = cmd.client_conn_throttle;
        await snapshot(next);
      },
    };
  }
  if (cmd.action === "delete") {
    check(row.label === cmd.expected_label && !row.inventory.listeners.length,
      "Remove every listener and enter the exact load balancer label.");
    return { method: "DELETE", path: base, verify: () => confirmDeleted(row) };
  }

  const configs = base + "/configs";
  if (cmd.action === "listener.create" || cmd.action === "listener.update") {
    const existing = cmd.action === "listener.update" ? row.inventory.listeners.find(c => c.id === cmd.listener_id) : undefined;
    if (cmd.action === "listener.update") {
      check(existing && existing.protocol === cmd.protocol, "Choose an existing listener. Protocol changes require a new listener.");
    }
    check(!row.inventory.listeners.some(c => c.id !== existing?.id && c.port === cmd.port), "Listener ports must be unique.");
    const body = listenerPayload(cmd);
    return {
      method: existing ? "PUT" : "POST", path: existing ? `${configs}/${existing.provider_id}` : configs, body,
      async verify(response, next) {
        const local = existing?.id ?? randomUUID();
        const entry = next.inventory.listeners.find(c => c.id === local);
        if (entry) entry.port = cmd.port;
        else next.inventory.listeners.push({ id: local, provider_id: id(response?.id), port: cmd.port, protocol: cmd.protocol, nodes: [] });
        const listener = (await snapshot(next)).listeners.find(item => item.id === local);
        check(listener && listener.algorithm === cmd.algorithm && listener.check === cmd.check &&
          listener.stickiness === cmd.stickiness && listener.check_passive === cmd.check_passive &&
          listener.check_attempts === cmd.check_attempts && listener.check_timeout === cmd.check_timeout &&
          listener.check_interval === cmd.check_interval && (!cmd.check_path || listener.check_path === cmd.check_path) &&
          (!cmd.check_body || listener.check_body === cmd.check_body));
        if (cmd.protocol === "https") {
          check(listener.fingerprint);
          const expected = cmd.ssl_cert ? new X509Certificate(cmd.ssl_cert).fingerprint :
            live.find(item => item.id === local)?.fingerprint;
          check(expected && listener.fingerprint.toLowerCase() === expected.toLowerCase());
        }
      },
    };
  }

  const config = row.inventory.listeners.find(c => c.id === cmd.listener_id);
  check(config, "Listener not found.");
  const path = `${configs}/${config.provider_id}`;
  if (cmd.action === "listener.delete") {
    check(config.port === cmd.expected_port && !config.nodes.length, "Remove all backends and confirm the listener port.");
    return {
      method:"DELETE", path,
      async verify(_, next) {
        next.inventory.listeners = next.inventory.listeners.filter(c => c.id !== config.id);
        await snapshot(next);
      },
    };
  }

  check(target && live.some(c => c.id === config.id));
  const previous = cmd.action === "backend.add" ? undefined : config.nodes.find(n => n.id === cmd.backend_id);
  if (cmd.action !== "backend.add") check(previous?.server_id === target.id);
  else check(!config.nodes.some(n => n.server_id === target.id), "This VM already serves this listener.");
  const local = previous?.id ?? randomUUID();
  const remove = cmd.action === "backend.remove";
  return {
    method: remove ? "DELETE" : previous ? "PUT" : "POST",
    path: path + "/nodes" + (previous ? "/" + previous.provider_id : ""),
    body: remove ? undefined : {
      address: `${target.address}:${cmd.port}`, label: nodeLabel(local), mode: cmd.mode, weight: cmd.weight,
    },
    async verify(response, next) {
      const changed = next.inventory.listeners.find(c => c.id === config.id)!;
      changed.nodes = changed.nodes.filter(n => n.id !== local);
      if (!remove) changed.nodes.push({
        id: local, provider_id: previous?.provider_id ?? id(response?.id), server_id: target.id,
        instance_id: target.linode_id, address: target.address, port: cmd.port,
      });
      const verified = (await snapshot(next)).listeners.find(c => c.id === config.id);
      const node = verified?.backends.find(n => n.id === local);
      check(verified && (remove ? !node : node && node.mode === cmd.mode && node.weight === cmd.weight));
    },
  };
}

export async function change(ctx: Context, uuid: string, cmd: Command) {
  const row = await load(ctx, uuid);
  check(row.state === "active" && row.revision === cmd.revision, conflict);
  let lease: VmLease | undefined;
  let claimed = false;
  try {
    let target: Target | undefined;
    if (cmd.action === "backend.add" || cmd.action === "backend.update" || cmd.action === "backend.remove") {
      const config = row.inventory.listeners.find(c => c.id === cmd.listener_id);
      const server = cmd.action === "backend.add" ? cmd.server_id : config?.nodes.find(n => n.id === cmd.backend_id)?.server_id;
      check(server && config, "Managed backend or listener not found.");
      // Authorize before taking the cross-service VM lock, then refresh under it.
      check((await targets(ctx,row)).some(t => t.id === server), "Choose an eligible VM in this region.");
      lease = await acquireVmMutation(server, "lb_node");
      target = (await targets(ctx,row)).find(t => t.id === server);
      check(target);
      await verifyTarget(target);
    }
    const live = await snapshot(row);
    if (cmd.action === "delete") {
      check(!(await list(url(row) + "/firewalls")).length, "Remove external firewall associations through support first.");
    }
    if (cmd.action === "listener.update") {
      const bound = row.inventory.listeners.find(c => c.id === cmd.listener_id)?.nodes ?? [];
      if (bound.length) {
        const vms = await targets(ctx,row);
        for (const node of bound) {
          const vm = vms.find(v => v.id === node.server_id);
          check(vm);
          await verifyTarget(vm);
        }
      }
    }
    const plan = prepare(row, cmd, live.listeners, target);
    const { data, error } = await ctx.db.rpc("claim_compute_load_balancer", {
      p_owner: ctx.owner, p_id: uuid, p_revision: cmd.revision, p_action: cmd.action,
      p_server: target?.id ?? null, p_instance: target?.linode_id ?? null,
      p_address: target?.address ?? null, p_lease: lease?.token ?? null,
    });
    if (error) throw new LBError(503, "Unable to verify the change reservation.");
    check(key.safeParse(data).success, conflict);
    claimed = true;
    return await dispatch(ctx, { ...row, revision: data }, plan, cmd.action, target, lease);
  } finally {
    if (!claimed) await lease?.release();
  }
}
