import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { reserveProvision, releaseProvision, settleProvision } from '@/config/billing-flow';
import { vmProvisionHold } from '@/lib/services/compute/providers/linode/provision-hold';

const mock = vi.hoisted(() => ({ rpc: vi.fn(), open: vi.fn(), deduct: vi.fn(), topup: vi.fn(), add: vi.fn() }));
vi.mock('@/lib/supabase/queries/billing', () => ({ Billing: { deduct: mock.deduct, topup: mock.topup } }));
vi.mock('@/lib/billing/meters', () => ({ openMeter: mock.open }));

const db = { rpc: mock.rpc } as unknown as SupabaseClient;
const owner = "customer";
const reserve = () => reserveProvision({
  initialCost: 0, hourlyRate: 0.01625, userId: owner,
  hold: vmProvisionHold(db, owner, 'customer-abc12', 'original-retry-key'),
});

beforeEach(() => {
  vi.resetAllMocks();
  mock.rpc.mockResolvedValue({ data: true });
  mock.add.mockResolvedValue(undefined);
  mock.open.mockResolvedValue(undefined);
});

describe('VM provisioning hold integration', () => {
  it('retains the owner and generated label and sends the original receipt on completion', async () => {
    mock.rpc.mockResolvedValueOnce({ data: 'held' });
    const { ok, reservation } = await reserve();
    expect(ok).toBe(true);
    const [name, receipt] = mock.rpc.mock.calls[0];
    expect(name).toBe('begin_compute_hold');
    expect(receipt).toEqual({ p_owner: owner, p_amount: 0.01625, p_label: 'customer-abc12',
      p_key: expect.stringMatching(/^[a-f0-9]{64}$/), p_id: expect.any(String) });
    await settleProvision({ reservation, initialCost: 0, serviceId: 'm', serviceType: 'compute', planKey: 'g7-dedicated-4-2',
      requireMeter: true, hourlyRate: reservation.reserved, addActive: mock.add });
    expect(mock.rpc.mock.calls[1]).toEqual(['finish_compute_hold', { p_owner: owner, p_id: receipt.p_id, p_outcome: 'completed' }]);
    expect(mock.open.mock.invocationCallOrder[0]).toBeLessThan(mock.rpc.mock.invocationCallOrder[1]);
    expect(mock.deduct).not.toHaveBeenCalled();
    expect(mock.topup).not.toHaveBeenCalled();
  });
  it('never debits twice when the first RPC reply is lost', async () => {
    mock.rpc.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({ data: 'duplicate' });
    expect(await reserve()).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(await reserve()).toMatchObject({ ok: false, reason: 'duplicate' });
    const [a, b] = mock.rpc.mock.calls;
    expect(a[1].p_id).not.toBe(b[1].p_id);
    expect(a[1].p_key).toBe(b[1].p_key);
    expect(mock.deduct).not.toHaveBeenCalled();
  });
  it('leaves a failed release for scheduled recovery without a second credit', async () => {
    mock.rpc.mockResolvedValueOnce({ data: 'held' }).mockRejectedValueOnce(new Error('lost receipt'));
    const { reservation } = await reserve();
    await releaseProvision(reservation, 'review');
    expect(mock.rpc.mock.calls[1][1]).toMatchObject({ p_outcome: 'review' });
    expect(mock.rpc).toHaveBeenCalledTimes(2);
    expect(mock.topup).not.toHaveBeenCalled();
  });
  it('preserves the live VM and meter when completion acknowledgment is lost', async () => {
    mock.rpc.mockResolvedValueOnce({ data: 'held' }).mockRejectedValueOnce(new Error('lost receipt'));
    const { reservation } = await reserve();
    await expect(settleProvision({ reservation, initialCost: 0, serviceId: 'm', serviceType: 'compute',
      hourlyRate: reservation.reserved, requireMeter: true, addActive: mock.add })).resolves.toBeUndefined();
    expect(mock.open).toHaveBeenCalledOnce();
    expect(mock.topup).not.toHaveBeenCalled();
  });
});
