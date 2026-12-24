import { beforeEach, expect, it, vi } from "vitest";
import { acquireVmMutation } from "@/lib/services/compute/mutation-lock";
import { withVmLease } from "@/lib/services/compute/with-vm-lease";

const mock = vi.hoisted(() => ({ rpc: vi.fn(), after: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createWorkerClient: () => ({ rpc: mock.rpc }) }));
vi.mock("next/server", () => ({ after: mock.after }));

beforeEach(() => {
  vi.resetAllMocks();
  mock.rpc.mockResolvedValue({ data: "acquired" });
});

it("retains the matching lease until the post-response watcher finishes", async () => {
  const finish = vi.fn().mockResolvedValue(undefined);
  await withVmLease(12, "power", async defer => { defer(finish); });
  expect(mock.rpc).toHaveBeenCalledTimes(1);
  const token = mock.rpc.mock.calls[0][1].p_token;
  await mock.after.mock.calls[0][0]();
  expect(finish).toHaveBeenCalledTimes(1);
  expect(mock.rpc).toHaveBeenLastCalledWith("release_vm_mutation", { p_server_id: 12, p_token: token });
});

it("releases on rejected immediate operations", async () => {
  await expect(withVmLease(7, "resize", async () => { throw Error("failed"); })).rejects.toThrow("failed");
  expect(mock.rpc).toHaveBeenCalledTimes(2);
});

it.each(["network", "busy", "missing", "volume"])("blocks conflicting changes when the database reports %s", async data => {
  mock.rpc.mockResolvedValueOnce({ data });
  const action = vi.fn();
  await expect(withVmLease(12, "delete", action)).rejects.toMatchObject({ status: 409 });
  expect(action).not.toHaveBeenCalled();
});

it("never grants a lease on a missing procedure or invalid result", async () => {
  mock.rpc.mockResolvedValueOnce({ error: { message: "RPC not installed" } }).mockResolvedValueOnce({ data: null });
  await expect(acquireVmMutation(7,"backup")).rejects.toMatchObject({status:503});
  await expect(acquireVmMutation(7,"backup")).rejects.toMatchObject({status:503});
});
