import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@/lib/services/compute/mutation-lock', async (original) => ({
  ...await original<typeof import('@/lib/services/compute/mutation-lock')>(),
  acquireVmMutation: async () => ({ token: 'test', release: async () => {} }),
}));
import type { SupabaseClient } from '@supabase/supabase-js';
import { startLinodeResizeFlow } from '@/lib/services/compute/providers/linode/flows';
import { pollLinodeInstance } from '@/lib/services/compute/providers/linode/lifecycle';

const mocks = vi.hoisted(() => ({
  after: vi.fn<(task: () => Promise<void>) => void>(),
  get: vi.fn(),
  worker: vi.fn(),
  rerate: vi.fn(),
}));

vi.mock('next/server', () => ({ after: mocks.after }));
vi.mock('@/lib/supabase/server', () => ({ createWorkerClient: mocks.worker }));
vi.mock('@/lib/services/linode/client', () => ({
  LinodeClient: { get: mocks.get, post: vi.fn().mockResolvedValue({}) },
}));
vi.mock('@/lib/billing/credits', () => ({
  BillingCredits: { hasSufficientBalance: vi.fn().mockResolvedValue(true), rerateActiveCompute: mocks.rerate },
}));
vi.mock('@/lib/services/shared/service-event-email', () => ({ sendServiceEventEmail: vi.fn() }));
vi.mock('@/lib/notifications/service', () => ({ NotificationService: {}, createServiceNotification: vi.fn() }));
vi.mock('@/lib/audit', () => ({ AuditLogService: {} }));
vi.mock('@/lib/services/compute/providers/linode/create', () => ({ validateRootPassword: vi.fn() }));
vi.mock('@/lib/pricing/linode-catalog', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/pricing/linode-catalog')>(),
  getLinodeCatalog: async () => ({
    regions: [{ id: "us-ord", status: "ok", capabilities: ["Backups"] }],
    regionsWithAvailabilityData: new Set(),
    plans: [{
      id: 'g6-standard-2', label: 'Standard 4GB', class: 'standard', vcpus: 2,
      memoryMB: 4096, diskGB: 80, listHourlyUSD: 0.036, regionPrices: [],
      markupPct: 1, floorPerHourUSD: 0, backupsHourlyUSD: 0.006,
    }],
  }),
}));

const oldType = 'g6-standard-1';
const targetType = 'g6-standard-2';

async function beginResize(withBackups = false) {
  const query = {
    update: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    single: vi.fn().mockResolvedValue({ data: { id: 7 }, error: null }),
  };
  const db = { from: () => query } as unknown as SupabaseClient;
  mocks.worker.mockResolvedValue(db);
  const result = await startLinodeResizeFlow({
    supabase: db, userId: 'owner', planSlug: `linode:${targetType}`,
    server: {
      id: 7, status: 'running', linode_id: 75, location: 'us-ord',
      plan_slug: `linode:${oldType}`, memory_mb: 2048, disk_gb: 50,
      details: withBackups ? { linode: { backups_enabled: true, backups_hourly_usd: 0.003, backups_plan_type: oldType } } : null,
      billing_service_id: 'meter',
    },
  });
  expect(result).toEqual({ ok: true });
  expect(query.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'provisioning' }));
  return { query, finish: mocks.after.mock.calls[0][0] };
}

describe('Linode resize confirmation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.get.mockReset();
    mocks.rerate.mockResolvedValue(undefined);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ['running', 'running'],
    ['offline', 'stopped'],
  ])('waits for the target plan to be %s before saving and re-rating', async (status, savedStatus) => {
    mocks.get
      .mockResolvedValueOnce({ type: oldType, status })
      .mockResolvedValueOnce({ type: targetType, status: 'migrating' })
      .mockResolvedValue({ type: targetType, status });
    const { query, finish } = await beginResize();
    const pending = finish();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.get).toHaveBeenCalledTimes(2);
    expect(query.update).toHaveBeenCalledTimes(1);
    expect(mocks.rerate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    await pending;
    expect(query.update).toHaveBeenLastCalledWith(expect.objectContaining({
      status: savedStatus, plan_slug: `linode:${targetType}`, hourly_cost: 0.036,
    }));
    expect(query.single).toHaveBeenCalledTimes(1);
    expect(mocks.rerate).toHaveBeenCalledExactlyOnceWith({ serviceId: 'meter', hourlyRate: 0.036 });
  });

  it('stores the destination backup rate so disabling backups removes only the new add-on', async () => {
    mocks.get.mockResolvedValue({ type: targetType, status: 'offline' });
    const { query, finish } = await beginResize(true);
    await finish();
    expect(query.update.mock.calls.at(-1)?.[0]).toMatchObject({
      hourly_cost: 0.042, monthly_cost: 30.24,
      details: { linode: { backups_hourly_usd: 0.006, backups_enabled: true, backups_plan_type: targetType } },
    });
    expect(mocks.rerate).toHaveBeenCalledWith({ serviceId: 'meter', hourlyRate: 0.042 });
  });

  it('times out on the old plan without changing specs or rates or promising a rollback', async () => {
    mocks.get.mockResolvedValue({ type: oldType, status: 'running' });
    const { query, finish } = await beginResize();
    const pending = finish();
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    await pending;
    expect(query.update).toHaveBeenCalledTimes(2);
    for (const [patch] of query.update.mock.calls) {
      expect(Object.keys(patch).sort()).toEqual(['details', 'status']);
    }
    const progress = query.update.mock.calls[1][0].details.provisioning;
    expect(progress.stage).toBe('failed');
    expect(progress.message).toMatch(/couldn't confirm/i);
    expect(progress.message).not.toMatch(/unchanged/i);
    expect(mocks.rerate).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'rejected', error: { message: 'write failed' } },
    { name: 'missing row', error: null },
  ])('does not re-rate after an unconfirmed final write ($name)', async ({ error }) => {
    mocks.get.mockResolvedValue({ type: targetType, status: 'running' });
    const { query, finish } = await beginResize();
    query.single.mockResolvedValue({ data: null, error });
    await finish();
    expect(query.single).toHaveBeenCalledTimes(1);
    expect(mocks.rerate).not.toHaveBeenCalled();
    expect(query.update.mock.calls.at(-1)?.[0].details.provisioning.stage).toBe('failed');
  });

  it('preserves status-only polling for other operations', async () => {
    mocks.get.mockResolvedValue({ type: oldType, status: 'running' });
    const poll = await pollLinodeInstance(75, { until: new Set(['running']), timeoutMs: 5_000 });
    expect(poll.ok).toBe(true);
    expect(mocks.get).toHaveBeenCalledTimes(1);
  });
});
