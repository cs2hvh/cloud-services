import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { monitorSamples } from '@/lib/services/compute/providers/linode/observability';
import { getLinodeMetricsResponse } from '@/lib/services/compute/providers/linode/ops';
import { checkVmAlerts } from '@/lib/services/compute/alerts';
import type { SupabaseClient } from '@supabase/supabase-js';

const m = vi.hoisted(() => ({
  request: vi.fn(), post: vi.fn(), get: vi.fn(), cache: vi.fn(),
}));
vi.mock('axios', () => ({ default: { post: m.post } }));
vi.mock('@/lib/services/linode/client', () => ({ LinodeClient: { request: m.request, get: m.get } }));
vi.mock('@/lib/redis', () => ({ redis: { set: m.cache, get: async () => null } }));

const now = Date.parse('2026-12-22T18:35:25Z');
const end = Date.parse('2026-12-22T18:35Z') / 1000;
const vm = { id: 11, linode_id: 22, location: 'us-mia', plan_slug: 'linode:example',
  created_at: '2026-12-22T18:24Z', cpu_cores: 4, owner_id: 'abc', status: 'running', name: 'demo' };
const row = (name: string, values: unknown[], id = '22') =>
  ({ metric: { entity_id: id, metric_name: 'avg_vm_' + name }, values });
const matrix = (...result: unknown[]) => ({
  data: { status: 'success', isPartial: false, data: { resultType: 'matrix', result } },
});
const cpu = row('cpu_usage_pct', [[end - 900, '88'], [end - 600, '75'], [end - 300, '90'], [end, '81']]);
const io = row('disk_io_rate_iops', [[end, '0.625']]);
const incoming = row('network_traffic_rate_kbps', [[end - 300, '0'], [end, '2.5']]);
const outgoing = row('network_traffic_rate_kbps', [[end - 300, null], [end, '4']]);
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('LINODE_API_URL', 'https://api.linode.com/v4');
  vi.spyOn(Date, 'now').mockReturnValue(now);
  m.get.mockResolvedValue({ id: 22, status: 'running', specs: { memory: 2048, vcpus: 4 } });
  m.request.mockImplementation(async (method: string) => {
    if (method === 'POST') return { token: 'scoped-fixture' };
    throw { status: 400, code: 'CAPACITY', message: 'Stats are unavailable at this time.' };
  });
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('dashboard and VM alert monitoring fallback', () => {
  it('uses only the scoped token, clips lifetime and converts normalized CPU, kbps and IOPS exactly once', async () => {
    m.post.mockResolvedValueOnce(matrix(cpu, io)).mockResolvedValueOnce(matrix(incoming)).mockResolvedValueOnce(matrix(outgoing));
    const result = await getLinodeMetricsResponse(vm);
    expect(m.request).toHaveBeenLastCalledWith('POST', '/monitor/services/linode/token',
      { entity_ids: [22] }, expect.objectContaining({ retry: false, maxRedirects: 0 }));
    expect(m.post).toHaveBeenCalledTimes(3);
    for (const [url, body, config] of m.post.mock.calls) {
      expect(url).toBe('https://monitor-api.linode.com/v2/monitor/services/linode/metrics');
      expect(body.entity_ids).toEqual([22]);
      expect(body.absolute_time_duration.end).toBe('2026-12-22T18:35:00Z');
      expect(config).toMatchObject({ maxRedirects: 0, headers: { Authorization: 'Bearer scoped-fixture' } });
    }
    expect(m.post.mock.calls[1][1].filters[0].value).toBe('publicin,privatein');
    expect(m.post.mock.calls[2][1].filters[0].value).toBe('publicout,privateout');
    expect(result.history).toHaveLength(3);
    expect(result.history[1]).toMatchObject({ net_in: 0, net_out: null, disk_iops: null });
    expect(result.metrics).toMatchObject({ sample_status: 'observed', cpu: 81, disk_read: null, disk_iops: 0.625, net_in: 312.5, net_out: 500 });
    expect(JSON.stringify([result, m.cache.mock.calls])).not.toContain('scoped-fixture');
  });

  it('rejects foreign, partial, duplicated and malformed CPU series', async () => {
    const partial = matrix(cpu);
    partial.data.isPartial = true;
    for (const bad of [partial, matrix(cpu, cpu), matrix(row('cpu_usage_pct', [[end, '87']], '99')),
      matrix(row('cpu_usage_pct', [[end, ''], [end, null], [end, '101'], [end, -1], [end + 300, 42]]))]) {
      m.post.mockResolvedValueOnce(bad);
      expect(await monitorSamples(22, { now, cpuOnly: true })).toEqual([]);
    }
  });

  it('never calls the external metrics host from a proxy installation or for invalid IDs', async () => {
    expect(await monitorSamples(0)).toEqual([]);
    vi.stubEnv('LINODE_API_URL', 'http://localhost:8080/v4');
    expect(await monitorSamples(22)).toEqual([]);
    expect(m.request).not.toHaveBeenCalled();
    expect(m.post).not.toHaveBeenCalled();
  });

  it('keeps measured CPU when an I/O series is absent and never invents traffic', async () => {
    m.post.mockResolvedValueOnce(matrix(cpu)).mockRejectedValue(new Error('Unavailable'));
    const result = await getLinodeMetricsResponse(vm);
    expect(result.metrics).toMatchObject({ cpu: 81, disk_iops: null, net_out: null, net_in: null });
  });

  it('suppresses stale observations while the first readings are pending', async () => {
    m.post.mockResolvedValue(matrix(row('cpu_usage_pct', [[end - 1200, '77']])));
    const result = await getLinodeMetricsResponse(vm);
    expect(result.history).toEqual([]);
    expect(result.metrics.sample_status).toBe('waiting');
  });

  it('keeps usable legacy data without requesting credentials for a second source', async () => {
    const v = [[end * 1000, 8]];
    m.request.mockResolvedValueOnce({ data: { cpu: [[end * 1000, 320]], io: { io: v }, netv4: { in: v, out: v } } });
    const result = await getLinodeMetricsResponse(vm);
    expect(result.metrics).toMatchObject({ cpu: 80, disk_read: 8, net_out: 1 });
    expect(result.metrics).not.toHaveProperty('disk_iops');
    expect(m.post).not.toHaveBeenCalled();
  });

  it('evaluates three recent Monitor intervals without dividing by core count again', async () => {
    m.post.mockResolvedValue(matrix(cpu));
    const rule = { server_id: 11, owner_id: 'abc', cpu_percent: 80, updated_at: vm.created_at };
    const rpc = vi.fn().mockResolvedValue({ data: true });
    const db = { rpc, from: (table: string) => ({
      select() { return this; }, eq() { return this; }, is() { return this; }, in() { return this; },
      or() { return this; }, order() { return this; }, limit() { return this; }, update() { return this; },
      then(done: (value: unknown) => void) { done({ data: table === 'servers' ? [vm] : [rule] }); },
    }) } as unknown as SupabaseClient;
    expect(await checkVmAlerts(db, now)).toEqual({ checked: 1, failed: 0, sent: 1, skipped: 0 });
    expect(m.post).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('emit_vm_alert', expect.objectContaining({
      p_owner: 'abc', p_server_id: 11, p_message: expect.stringMatching(/82.0%/),
    }));
  });
});
