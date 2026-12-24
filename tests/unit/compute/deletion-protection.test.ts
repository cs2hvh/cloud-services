import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { customerDestroy } from "@/lib/services/compute/deletion-protection";

function setup() {
  const query = {
    update: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), is: vi.fn().mockReturnThis(),
    or: vi.fn().mockReturnThis(), select: vi.fn().mockReturnThis(), maybeSingle: vi.fn(),
  };
  const db = { from: () => query } as unknown as SupabaseClient;
  const destroy = vi.fn().mockResolvedValue({ success: true });
  return { query, destroy, run: () => customerDestroy(db, 3, "owner", destroy) };
}
describe("customer delete claim", () => {
  beforeEach(() => { vi.stubEnv("VM_DELETION_PROTECTION", "off"); });
  afterEach(() => vi.unstubAllEnvs());

  it("makes a conditional claim even when new activations are disabled", async () => {
    const { query, destroy, run } = setup();
    query.maybeSingle.mockResolvedValueOnce({ data: null })
      .mockResolvedValueOnce({ data: { customer_delete_protection: "active" } });
    expect(await run()).toMatchObject({ success: false, guardError: "DELETE_PROTECTED" });
    expect(destroy).not.toHaveBeenCalled();
    expect(query.is).toHaveBeenCalledWith("customer_delete_protection", null);
    expect(query.eq).toHaveBeenCalledWith("owner_id", "owner");
    expect(query.or).toHaveBeenCalledWith(expect.stringContaining("customer_delete_started_at.lt."));
  });

  it("allows the claim holder alone to dispatch teardown", async () => {
    const { query, destroy, run } = setup();
    query.maybeSingle.mockResolvedValueOnce({ data: { id: 3 } }).mockResolvedValueOnce({ data: null })
      .mockResolvedValueOnce({ data: { customer_delete_started_at: "now" } });
    expect(await run()).toEqual({ success: true });
    expect(await run()).toMatchObject({ success: false, guardError: "DELETE_PENDING" });
    expect(destroy).toHaveBeenCalledOnce();
  });

  it("keeps a timed-out claim and releases a rejected submission by exact claim timestamp", async () => {
    const { query, destroy, run } = setup();
    query.maybeSingle.mockResolvedValue({ data: { id: 3 } });
    destroy.mockResolvedValueOnce({ success: false, providerUncertain: true })
      .mockResolvedValueOnce({ success: false, providerUncertain: false });
    await run();
    expect(query.update).toHaveBeenCalledOnce();
    await run();
    expect(query.update).toHaveBeenLastCalledWith({ customer_delete_started_at: null });
    expect(query.eq).toHaveBeenLastCalledWith("customer_delete_started_at", query.update.mock.calls[1][0].customer_delete_started_at);
  });

  it("permits pre-migration deletes only after the database confirms the column is absent", async () => {
    const { query, destroy, run } = setup();
    query.maybeSingle.mockResolvedValueOnce({ error: { code: "PGRST204" } })
      .mockResolvedValueOnce({ error: { code: "42703", message: "column servers.customer_delete_protection does not exist" } });
    expect(await run()).toEqual({ success: true });
    expect(destroy).toHaveBeenCalledOnce();
  });

  it.each([
    [{ error: { code: "PGRST204" } }, { data: { customer_delete_protection: "protected" } }],
    [{ error: { code: "PGRST204" } }, { error: { code: "PGRST204" } }],
    [{ error: { code: "42703" } }, { error: { code: "42703", message: "another missing column" } }],
    [{ error: { code: "TIMEOUT" } }, {}],
    [{ data: null }, { error: { code: "TIMEOUT" } }],
  ])("does not dispatch a delete on failed verification %#", async (write, read) => {
    const { query, destroy, run } = setup();
    query.maybeSingle.mockResolvedValueOnce(write).mockResolvedValueOnce(read);
    expect(await run()).toMatchObject({ success: false, guardError: "PROTECTION_UNAVAILABLE" });
    expect(destroy).not.toHaveBeenCalled();
  });
});
