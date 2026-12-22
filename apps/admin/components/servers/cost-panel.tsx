import type { CostReport } from "@admin/lib/compute-costs";

function amount(value: number | undefined, hourly = false) {
  return value == null ? "—" : value.toLocaleString("en-US", {
    style: "currency", currency: "USD", maximumFractionDigits: hourly ? 5 : 2,
  });
}

export function CostPanel({ costs, loading, retry }: {
  costs: CostReport | null; loading: boolean; retry: () => void;
}) {
  const metrics = [
    ["Quoted", "quoted_usd"],
    ["List cost", "estimated_cost_usd"],
    ["Gross profit", "estimated_gross_profit_usd"],
  ] as const;
  return (
    <section className="mt-3 space-y-4 rounded-xl border bg-card p-5" aria-label="Linode profitability" aria-busy={loading}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Linode profitability estimate</h2>
        <button type="button" className="rounded-md border px-3 py-1.5 text-xs hover:bg-muted disabled:opacity-60"
          disabled={loading} onClick={retry}>{loading ? "Checking…" : costs ? "Refresh" : "Retry"}</button>
      </div>
      {!costs ? (
        <p role="status" className="text-sm text-muted-foreground">
          {loading ? "Matching active meters and catalog prices…" : "Cost data unavailable. No estimate was calculated."}
        </p>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {metrics.map(([label, key]) => (
              <div key={key} className="rounded-lg border bg-muted/20 p-3">
                <p className="text-xs text-muted-foreground">{label} per month</p>
                <p className={`mt-1 text-xl font-semibold tabular-nums ${(costs.monthly?.[key] ?? 0) < 0 ? "text-rose-500" : ""}`}>
                  {amount(costs.monthly?.[key])}
                </p>
                <p className="mt-1 text-xs tabular-nums text-muted-foreground">{amount(costs.hourly?.[key], true)} per hour</p>
              </div>
            ))}
          </div>
          <div className="flex flex-wrap gap-x-5 gap-y-2 text-xs tabular-nums">
            <span>Matched {costs.matched} / {costs.inventory}</span>
            <span>Missing meters {costs.missing_meter}</span>
            <span>Unknown price {costs.unknown_price}</span>
            <span>Excluded state {costs.excluded_state}</span>
            <span className={costs.negative_margin ? "text-rose-500" : ""}>Negative margin {costs.negative_margin}</span>
          </div>
          <div className="space-y-1 text-xs leading-relaxed text-muted-foreground">
            <p>{costs.hours_per_month} hours per month. Oldest matched catalog sync {costs.oldest_catalog_sync ? new Date(costs.oldest_catalog_sync).toLocaleString() : "unknown"}.</p>
            <p>{costs.basis} {costs.exclusions}</p>
          </div>
        </>
      )}
    </section>
  );
}
