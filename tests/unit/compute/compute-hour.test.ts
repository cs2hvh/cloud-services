import { describe, expect, it } from "vitest";
import { computeHourEligibility } from "@/scripts/billing/compute-hour";

describe("VM billing period eligibility", () => {
  const hour = new Date("2026-10-15T09:00:00Z");
  it("excludes VMs created between the cutoff and the scheduled sweep", () => {
    expect(computeHourEligibility("2026-10-15T10:05:00Z", hour)).toBe("before-start");
    expect(computeHourEligibility("2026-10-15T12:00:00+02:00", hour)).toBe("before-start");
  });
  it("preserves the existing pricing rule for overlapping hours", () => {
    expect(computeHourEligibility("2026-10-15T09:59:59.999Z", hour)).toBe("eligible");
    expect(computeHourEligibility("2026-09-01T08:00:00Z", hour)).toBe("eligible");
  });
  it("reports invalid input instead of charging", () => {
    expect(computeHourEligibility("", hour)).toBe("invalid");
    expect(computeHourEligibility("bad time", hour)).toBe("invalid");
  });
});
