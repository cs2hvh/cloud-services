import type { SupabaseClient } from '@supabase/supabase-js';
import { NextRequest } from 'next/server';
import { GET as getTypes } from '@/app/api/v1/compute/types/route';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import snapshot from './fixtures/linode-regions.json';
import { syncLinodeCatalog } from '@/lib/services/linode/catalog-sync';
import { capacityByRegion, getLinodeCatalog, invalidateLinodeCatalogCache, isTypeAvailableInRegion } from '@/lib/pricing/linode-catalog';
import { getLinodeOptionsResponse, type LinodeComputeOptions } from '@/lib/services/compute/providers/linode/options';
import { getLinodeResizeOptions, startLinodeResize } from '@/lib/services/compute/providers/linode/ops';
import { handleLinodeCreate } from '@/lib/services/compute/providers/linode/create';

const mock = vi.hoisted(() => ({ read: vi.fn(), db: vi.fn(), post: vi.fn(), reserve: vi.fn() }));
vi.mock('@/lib/services/linode/client', () => ({ LinodeClient: { getAllPages: mock.read, post: mock.post } }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: mock.db, createWorkerClient: mock.db }));
vi.mock('@/lib/admin/platform-settings', () => ({ getLinodeDeployEnabled: async () => true }));
vi.mock('@/lib/api-auth', () => ({
  authenticateApiRequest: async () => ({ authenticated: true, userId: 'customer' }),
  getRateLimitConfig: () => ({ limit: 30, windowMs: 60000 }),
}));
vi.mock('@/lib/cooldown/userbased', () => ({ limitByUser: () => ({ allowed: true }) }));
vi.mock('@/config/billing-flow', () => ({ reserveProvision: mock.reserve }));
vi.mock('@/lib/services/shared/service-event-email', () => ({ sendServiceEventEmail: vi.fn() }));
vi.mock('@/lib/notifications/service', () => ({ NotificationService: {}, createServiceNotification: vi.fn() }));
vi.mock('@/lib/services/compute/server-lifecycle', () => ({ destroyServer: vi.fn() }));

type Row = Record<string, unknown>;
const types = snapshot.types;
const regions = snapshot.regions.map(({ stock: _, ...region }) => region);
// Public capture of 2026-12-22. Each region's bit string is indexed by the
// supplied types array, including non-CPU plans, never by a plan's size.
function stockFor(region: string) {
  const entry = snapshot.regions.find(item => item.id === region)!;
  return types.map((type, index) => ({ region, plan: type.id, available: entry.stock[index] === '1' }));
}
const regionIds = snapshot.regions.map(region => region.id);
const cpu = types.filter(type => !['gpu', 'accelerated'].includes(type.class));
const G8 = 'g8-dedicated-4-2';
const G7 = 'g7-dedicated-4-2';
const G6 = 'g6-dedicated-2';
const image = { id: 'linode/debian12', label: 'Debian', is_public: true, size: 2400, vendor: 'Debian' };

// Exercise real sync and runtime projections with a short PostgREST page cap.
function database() {
  const tables: Record<string, Row[]> = {};
  const ranges: number[] = [];
  let failed = false;
  let failedPage = -1;
  class Query {
    conditions: ((r: Row) => boolean)[] = [];
    offset = 0;
    limit = 5000;
    patch: Row | undefined;
    remove = false;
    constructor(public table: string) { tables[table] ??= []; }
    select() { return this; }
    order() { return this; }
    update(patch: Row) { this.patch = patch; return this; }
    delete() { this.remove = true; return this; }
    eq(k: string, value: unknown) { this.conditions.push(r => r[k] === value); return this; }
    lt(k: string, value: string) { this.conditions.push(r => String(r[k]) < value); return this; }
    in(k: string, values: unknown[]) { this.conditions.push(r => values.includes(r[k])); return this; }
    not(k: string, _op: string, filter: string) {
      const values = JSON.parse('[' + filter.slice(1, -1) + ']') as unknown[];
      this.conditions.push(r => !values.includes(r[k])); return this;
    }
    range(start: number, end: number) {
      ranges.push(start);
      this.offset = start; this.limit = Math.min(317, end + 1 - start); return this;
    }
    upsert(rows: Row[], options: { onConflict: string; ignoreDuplicates?: boolean }) {
      const columns = options.onConflict.split(',');
      for (const row of rows) {
        const existing = tables[this.table].find(r => columns.every(key => r[key] === row[key]));
        if (existing) {
          if (!options.ignoreDuplicates) Object.assign(existing, row);
        } else {
          tables[this.table].push({ is_active: true, markup_pct: 1, floor_per_hour_usd: 0, ...row });
        }
      }
      return this;
    }
    then(resolve: (result: unknown) => void) {
      if (failed || (this.table === 'linode_region_availability' && this.offset === failedPage)) {
        resolve({ error: { message: 'Unavailable' } }); return;
      }
      const rows = tables[this.table].filter(row => this.conditions.every(test => test(row)));
      if (this.patch) rows.forEach(row => Object.assign(row, this.patch));
      if (this.remove) tables[this.table] = tables[this.table].filter(row => !rows.includes(row));
      resolve({ data: rows.slice(this.offset, this.offset + this.limit), count: rows.length });
    }
  }
  const db = { from: (table: string) => new Query(table) } as unknown as SupabaseClient;
  return { db, tables, ranges, fail: () => { failed = true; }, failPage: (offset: number) => { failedPage = offset; } };
}

let local: ReturnType<typeof database>;
let capacity: (region: string) => ReturnType<typeof stockFor>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(snapshot.time));
  invalidateLinodeCatalogCache();
  local = database();
  mock.db.mockResolvedValue(local.db);
  capacity = stockFor;
  mock.read.mockImplementation(async (path: string) => {
    if (path === '/regions') return regions;
    if (path === '/linode/types') return types;
    if (path === '/images') return [image];
    const match = /^\/regions\/([^/]+)\/availability$/.exec(path);
    if (!match) throw new Error('Unexpected endpoint');
    return capacity(match[1]);
  });
});
afterEach(() => {
  invalidateLinodeCatalogCache();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function options() {
  const response = await getLinodeOptionsResponse(local.db, 'customer');
  return (await response.json()).data as LinodeComputeOptions;
}

function create(region: string, type: string) {
  return handleLinodeCreate({
    user: { id: 'customer' }, supabase: local.db, idempComplete: null,
    body: { region, type, image: image.id, root_pass: 'test-example-912', label: 'test-machine' },
  });
}

describe('regional compute catalog', () => {
  it('reads all 33 regions and all 56 customer plan IDs without collapsing same-size generations', async () => {
    expect(await syncLinodeCatalog()).toMatchObject({
      regions: 33, types: 75, availabilityPairs: 2475, availabilityFailures: [],
    });
    expect(mock.read.mock.calls.filter(([path]) => path.endsWith('/availability')).map(([path]) => path).sort())
      .toEqual(regionIds.map(id => '/regions/' + id + '/availability').sort());
    const result = await options();
    expect(result.plans).toHaveLength(56);
    expect(result.regions).toHaveLength(33);
    expect(result.plans.filter(plan => plan.generation === 'G8')).toHaveLength(17);
    expect(result.plans.map(plan => plan.id).sort()).toEqual(cpu.map(plan => plan.id).sort());
    expect(result.plans.some(plan => /^(gpu|accelerated)$/.test(plan.class))).toBe(false);
    expect(local.ranges).toEqual([0, 317, 634, 951, 1268, 1585, 1902, 2219]);
    for (const region of result.regions) {
      const pairs = result.availability[region.id];
      const source = stockFor(region.id).filter(row => cpu.some(plan => plan.id === row.plan));
      expect(pairs).toEqual(Object.fromEntries(source.map(row => [row.plan, row.available])));
      expect(region.availabilityCheckedAt).toBe(snapshot.time);
    }
    expect(Object.values(result.availability).flatMap(row => Object.values(row)).filter(Boolean)).toHaveLength(1346);
    expect(result.availability['us-east']).toMatchObject({ [G6]: true, [G7]: false, [G8]: false });
    for (const type of cpu) {
      const plan = result.plans.find(p => p.id === type.id)!;
      expect(plan).toMatchObject({ vcpus: type.vcpus, memoryMB: type.memory, diskGB: type.disk / 1024,
        transferGB: type.transfer, networkOutMbps: type.network_out, price: { hourlyUSD: type.price.hourly } });
      for (const price of type.region_prices) {
        const backup = type.addons.backups.region_prices.find(r => r.id === price.id)!;
        expect(plan.regionOverrides[price.id]).toMatchObject({ hourlyUSD: price.hourly, backupsHourlyUSD: backup.hourly });
      }
    }
    const catalog = await getLinodeCatalog(local.db);
    expect(catalog.plans.find(plan => plan.id === G8)?.listMonthlyUSD).toBeNull();
    expect(result.plans.find(plan => plan.id === G8)).toMatchObject({
      generation: 'G8', vcpus: 2, memoryMB: 4096, diskGB: 41, transferGB: 0,
      price: { hourlyUSD: 0.07, monthlyUSD: 50.4 },
    });
  });

  it('preserves disabled regions, plans, pricing, markup and floor after a repeat sync', async () => {
    await syncLinodeCatalog();
    const { tables } = local;
    tables.linode_regions.find(row => row.id === 'us-east')!.is_active = false;
    tables.linode_types.find(row => row.id === G6)!.is_active = false;
    tables.linode_pricing.find(row => row.type_id === G7)!.is_active = false;
    Object.assign(tables.linode_pricing.find(row => row.type_id === G8)!, { markup_pct: 1.5, floor_per_hour_usd: 0.11 });
    await syncLinodeCatalog();
    const { availability, plans, regions } = await options();
    expect(regions).toHaveLength(32);
    expect(plans).toHaveLength(54);
    expect(availability['us-east']).toBeUndefined();
    expect(availability['br-gru'][G6]).toBeUndefined();
    expect(availability['br-gru'][G7]).toBeUndefined();
    const plan = plans.find(plan => plan.id === G8)!;
    expect(plan.price.hourlyUSD).toBe(0.11);
    expect(plan.regionOverrides['br-gru']).toMatchObject({ hourlyUSD: 0.147, backupsHourlyUSD: 0.00776 });
    expect(JSON.stringify(plan)).not.toMatch(/markup|floor|listHourly|backups_hourly/);
  });

  it('serves the same observed matrix and regional estimates through the public API', async () => {
    await syncLinodeCatalog();
    const dashboard = await options();
    const result = await getTypes(new NextRequest('https://example.org/api/v1/compute/types'), { params: Promise.resolve({}) });
    expect(result.status).toBe(200);
    const body = await result.json();
    expect(body.meta.total).toBe(56);
    expect(body.meta.availability).toEqual(dashboard.availability);
    expect(body.meta.availability_checked_at['br-gru']).toBe(snapshot.time);
    const plan = body.data.find((row: { id: string }) => row.id === G8);
    expect(plan).toMatchObject({ generation: 'G8', transfer_gb: 0, pricing: { monthly: 50.4 } });
    expect(plan.region_prices).toContainEqual(expect.objectContaining({
      region: 'br-gru', hourly: 0.098, backups_hourly: 0.00517,
    }));
    expect(JSON.stringify(body)).not.toMatch(/markup_pct|floor_per_hour|listHourlyUSD/);
  });

  it('prunes absent pairs without inventing positive stock after partial, failed or empty reads', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await syncLinodeCatalog();
    vi.setSystemTime(Date.now() + 3600000);
    capacity = region => {
      if (region === 'us-west') throw new Error('Unavailable');
      if (region === 'fr-par') return [];
      if (region === 'au-mel') return stockFor('us-west');
      if (region === 'us-east') return stockFor(region).filter(row => row.plan !== G6);
      return stockFor(region);
    };
    expect((await syncLinodeCatalog()).availabilityFailures).toEqual(['au-mel', 'us-west']);
    const saved = local.tables.linode_region_availability;
    expect(saved.some(row => row.region_id === 'us-west')).toBe(true);
    expect(saved.some(row => row.region_id === 'us-east' && row.type_id === G6)).toBe(false);
    expect(saved.some(row => row.region_id === 'fr-par')).toBe(false);
    const catalog = await getLinodeCatalog(local.db);
    const matrix = capacityByRegion(catalog);
    expect(matrix['us-west']).toEqual({});
    expect(matrix['au-mel']).toEqual({});
    expect(matrix['fr-par']).toEqual({});
    expect(matrix['us-east'][G6]).toBeUndefined();
    expect(matrix['us-east'][G8]).toBe(false);
    expect(isTypeAvailableInRegion(catalog, G6, 'us-east')).toBe(true);
    expect(catalog.regions.find(row => row.id === 'us-west')?.availabilityCheckedAt).toBeNull();
    vi.setSystemTime(Date.now() + 65000);
    local.fail();
    const stale = await getLinodeCatalog(local.db);
    expect(capacityByRegion(stale)['us-east']).toEqual({});
  });

  it('withholds an incomplete capacity response without dropping valid active plans or reactivating disabled ones', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await syncLinodeCatalog();
    local.tables.linode_pricing.find(row => row.type_id === G8)!.is_active = false;
    local.failPage(317);
    const result = await options();
    expect(result.plans).toHaveLength(55);
    expect(result.plans.some(plan => plan.id === G8)).toBe(false);
    expect(result.regions.every(region => region.availabilityCheckedAt === null)).toBe(true);
    expect(Object.values(result.availability).every(pairs => Object.keys(pairs).length === 0)).toBe(true);
  });

  it('validates the exact regional type before creation and during resize and uses the regional backup quote', async () => {
    await syncLinodeCatalog();
    expect((await create('us-east', G8)).status).toBe(409);
    expect((await create('us-east', 'g1-gpu-rtx6000-1')).status).toBe(400);
    expect(mock.reserve).not.toHaveBeenCalled();
    const vm = { id: 6, linode_id: 7, location: 'us-east', disk_gb: 25, plan_slug: 'linode:g6-nanode-1' };
    const { plans } = await getLinodeResizeOptions(vm, local.db);
    expect(plans).toHaveLength(56);
    expect(plans.find(p => p.slug === 'linode:' + G6)).toMatchObject({ available: true, fits: true });
    expect(plans.find(p => p.slug === 'linode:' + G8)).toMatchObject({
      available: false, generation: 'G8', fits: false, diskGB: 41,
    });
    await expect(startLinodeResize(vm, G8, local.db)).rejects.toMatchObject({ statusCode: 409 });
    await expect(startLinodeResize({ ...vm, location: 'missing' }, G6, local.db)).rejects.toMatchObject({ statusCode: 409 });
    expect(mock.post).not.toHaveBeenCalled();
    const backupServer = { ...vm, location: 'br-gru', details: { linode: { backups_enabled: true } } };
    const regional = await getLinodeResizeOptions(backupServer, local.db);
    expect(regional.plans.find(p => p.slug === 'linode:' + G8)).toMatchObject({
      available: true, fits: true, hourlyUSD: 0.10317, monthlyUSD: 74.28,
    });
    const accepted = await startLinodeResize(backupServer, G8, local.db);
    expect(accepted.newHourlyRate).toBe(0.10317);
    expect(mock.post).toHaveBeenCalledTimes(1);
  });
});
