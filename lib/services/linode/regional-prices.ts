type Regional = { id: string; hourly?: number; monthly?: number | null; backups_hourly?: number; backups_monthly?: number };
type Backup = { id: string; hourly: number; monthly: number | null };

// Merge compute and backup prices from the same provider response before upsert.
export function mergeBackupRates(prices: Regional[], backups: Backup[]): Regional[] {
  const merged = new Map(prices.map(p => [p.id, { ...p }]));
  if (merged.size !== prices.length) throw new Error("Duplicate regional price");
  const seen = new Set<string>();
  for (const backup of backups) {
    if (!backup.id || seen.has(backup.id) || !Number.isFinite(backup.hourly) || backup.hourly < 0) {
      throw new Error("Invalid regional backup price");
    }
    seen.add(backup.id);
    const item = merged.get(backup.id) ?? { id: backup.id };
    item.backups_hourly = backup.hourly;
    if (backup.monthly != null && Number.isFinite(backup.monthly) && backup.monthly >= 0) item.backups_monthly = backup.monthly;
    merged.set(backup.id, item);
  }
  return [...merged.values()];
}
