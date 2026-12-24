import { describe, expect, it } from "vitest";
import { decideComputeHour, type ComputeVersion } from "@/scripts/billing/compute-history";

const period = new Date("2026-09-12T09:00:00Z");
const base: ComputeVersion = {
  meter_id: "a", service_id: "b", user_id: "c", plan_key: "old", units: 1, hourly_cost: 0.036,
  resource_status: "running", meter_status: "active", meter_started_at: "2026-09-12T08:12:00Z",
  valid_from: "2026-09-12T08:12:00Z", valid_to: "2026-09-12T10:05:00Z",
};
const half = "2026-09-12T09:30:00Z";
const split = (different: Partial<ComputeVersion>) => decideComputeHour([
  { ...base, valid_to: half }, { ...base, valid_from: half, ...different },
], period);

describe("historical compute costs", () => {
  it("a VM deleted five minutes after the hour still qualifies", () => {
    expect(decideComputeHour([base], period).state).toBe("eligible");
  });
  it("keeps full-hour stopped charges and overlapping starts but skips a partial final hour", () => {
    expect(split({ resource_status: "stopped" }).state).toBe("eligible");
    expect(decideComputeHour([{...base, meter_started_at:half, valid_from:half}], period).state).toBe("eligible");
    expect(decideComputeHour([{...base, valid_to:half}], period).state).toBe("skip");
    expect(split({ resource_status: "destroyed" }).state).toBe("skip");
  });
  it.each([
    { plan_key: "new" }, { hourly_cost: 0.04 }, { units: 2 }, { user_id: "another" },
    { meter_status: "suspended" }, { resource_status: "owner-mismatch" },
    { valid_from: "2026-09-12T09:31:00Z" }, { valid_from: "2026-09-12T09:29:00Z" },
  ])("flags ambiguous terms instead of inventing a price %#", change => {
    expect(split(change).state).toBe("review");
  });
});
