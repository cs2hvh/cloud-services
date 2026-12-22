// A VM first metered at or after the end of the hour could not have used it.
export function computeHourEligibility(startedAt: string, period: Date) {
  const start = typeof startedAt === "string" ? Date.parse(startedAt) : NaN;
  const hour = period.getTime();
  if (!Number.isFinite(start) || !Number.isFinite(hour)) return "invalid";
  return start < hour + 3_600_000 ? "eligible" : "before-start";
}
