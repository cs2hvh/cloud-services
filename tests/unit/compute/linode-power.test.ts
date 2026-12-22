import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@/lib/services/compute/mutation-lock', async (original) => ({
  ...await original<typeof import('@/lib/services/compute/mutation-lock')>(),
  acquireVmMutation: async () => ({ token: 'test', release: async () => {} }),
}));
import type { SupabaseClient } from '@supabase/supabase-js';
import { linodePower } from '@/lib/services/compute/providers/linode/power';

const mocks = vi.hoisted(() => ({
  after: vi.fn<(callback: () => Promise<void>) => void>(),
  request: vi.fn(),
}));

vi.mock('next/server', () => ({ after: mocks.after }));
vi.mock('@/lib/services/linode/client', () => ({ LinodeClient: { request: mocks.request } }));

const row = { id: 7, linode_id: 72, status: 'running' };
const query = {
  update: vi.fn().mockReturnThis(),
  eq: vi.fn().mockReturnThis(),
  select: vi.fn().mockReturnThis(),
  maybeSingle: vi.fn(),
};
const db = { from: () => query } as unknown as SupabaseClient;

describe('power state confirmation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.request.mockReset();
    query.maybeSingle.mockResolvedValue({ data: { id: 7 }, error: null });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function finish() {
    const watcher = mocks.after.mock.calls[0][0]();
    await vi.runAllTimersAsync();
    await watcher;
  }

  it('treats a busy destination immediately after migration as a conflict without replaying boot', async () => {
    mocks.request.mockRejectedValueOnce({ code: 'INVALID', status: 400, message: 'Linode busy.' });
    const response = await linodePower(db, { ...row, status: 'stopped' }, 'start');
    expect(response).toMatchObject({ ok: false, code: 'INVALID_STATE', httpStatus: 409 });
    expect(mocks.request).toHaveBeenCalledOnce();
    expect(mocks.after).not.toHaveBeenCalled();
    expect(query.update).not.toHaveBeenCalled();
  });

  it('confirms shutdown only when the target instance is offline', async () => {
    mocks.request.mockResolvedValueOnce({}).mockResolvedValueOnce({ id: 72, status: 'offline' });
    expect(await linodePower(db, row, 'stop')).toEqual({ ok: true, status: 'stopped', pending: false });
    expect(mocks.request).toHaveBeenCalledWith('POST', '/linode/instances/72/shutdown', {}, { retry: false });
    expect(query.update).toHaveBeenCalledWith({ status: 'stopped' });
    expect(query.eq.mock.calls).toEqual([['id', 7], ['linode_id', 72], ['status', 'running']]);
    expect(mocks.after).not.toHaveBeenCalled();
  });

  it('returns the old state until the boot is observed', async () => {
    mocks.request.mockResolvedValueOnce({}).mockResolvedValueOnce({ id: 72, status: 'booting' })
      .mockResolvedValueOnce({ id: 72, status: 'running' });
    expect(await linodePower(db, { ...row, status: 'stopped' }, 'start'))
      .toEqual({ ok: true, status: 'stopped', pending: true });
    expect(query.update).not.toHaveBeenCalled();
    await finish();
    expect(query.update).toHaveBeenCalledWith({ status: 'running' });
  });

  it('does not accept a stale running observation as a completed reboot', async () => {
    mocks.request.mockResolvedValueOnce({}).mockResolvedValueOnce({ id: 72, status: 'running' })
      .mockResolvedValueOnce({ id: 72, status: 'rebooting' })
      .mockResolvedValueOnce({ id: 72, status: 'running' });
    expect(await linodePower(db, row, 'reboot')).toMatchObject({ pending: true });
    expect(query.update).not.toHaveBeenCalled();
    await finish();
    expect(query.update).toHaveBeenCalledOnce();
    expect(mocks.request).toHaveBeenCalledTimes(4);
  });

  it('does not write the desired state if the instance never transitions', async () => {
    mocks.request.mockResolvedValueOnce({}).mockResolvedValue({ id: 72, status: 'running' });
    expect(await linodePower(db, row, 'stop')).toMatchObject({ status: 'running', pending: true });
    await finish();
    expect(query.update).not.toHaveBeenCalled();
    expect(mocks.request.mock.calls.filter(([method]) => method === 'POST')).toHaveLength(1);
  });

  it('observes an ambiguous submission without retrying the power action', async () => {
    mocks.request.mockRejectedValueOnce({ code: 'TIMEOUT' }).mockResolvedValueOnce({ id: 72, status: 'offline' });
    expect(await linodePower(db, row, 'stop')).toMatchObject({ ok: false, httpStatus: 502 });
    await finish();
    expect(query.update).toHaveBeenCalledWith({ status: 'stopped' });
    expect(mocks.request.mock.calls.filter(([method]) => method === 'POST')).toHaveLength(1);
  });

  it('rejects a power command during provisioning', async () => {
    expect(await linodePower(db, { ...row, status: 'provisioning' }, 'stop')).toMatchObject({ ok: false, httpStatus: 409 });
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it('does not publish completion if persisting the observed state fails', async () => {
    query.maybeSingle.mockResolvedValueOnce({ error: new Error('write failed') });
    mocks.request.mockResolvedValueOnce({}).mockResolvedValue({ id: 72, status: 'offline' });
    expect(await linodePower(db, row, 'stop')).toMatchObject({ pending: true, status: 'running' });
    await finish();
    expect(query.update).toHaveBeenCalledTimes(2);
  });
});
