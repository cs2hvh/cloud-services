import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { POST } from '@/app/api/internal/linode/operations/route';

const jobs = vi.hoisted(()=>({
  guard:vi.fn(), lock:vi.fn(), unlock:vi.fn(), alerts:vi.fn(), moves:vi.fn(), volumes:vi.fn(),
}));
vi.mock('@/lib/redis',()=>({redis:{set:jobs.lock,eval:jobs.unlock}}));
vi.mock('@/lib/api/internal-cron-auth',()=>({authorizeInternalCron:jobs.guard}));
vi.mock('@/lib/supabase/server',()=>({createWorkerClient:()=>({})}));
vi.mock('@/lib/services/compute/alerts',()=>({checkVmAlerts:jobs.alerts}));
vi.mock('@/lib/services/compute/providers/linode/mobility',()=>({reconcileMobility:jobs.moves}));
vi.mock('@/lib/services/compute/providers/linode/storage-reconcile',()=>({reconcileStorageVolumes:jobs.volumes}));

const request=()=>POST(new NextRequest('https://example.org/api/internal/linode/operations',{method:'POST'}));
describe('scheduled VM check',()=>{
  beforeEach(()=>{
    vi.resetAllMocks();
    jobs.guard.mockReturnValue(true);
    jobs.lock.mockResolvedValue('OK');
    jobs.unlock.mockResolvedValue(1);
    jobs.moves.mockResolvedValue({review:0,failed:0});
    jobs.alerts.mockResolvedValue({failed:0});
    jobs.volumes.mockResolvedValue({review:0,errors:0});
  });
  it('rejects unauthorized requests and skips an already running check',async()=>{
    jobs.guard.mockReturnValueOnce(false);
    expect((await request()).status).toBe(403);
    expect(jobs.lock).not.toHaveBeenCalled();
    jobs.lock.mockResolvedValueOnce(null);
    expect(await (await request()).json()).toMatchObject({skipped:true});
    expect(jobs.alerts).not.toHaveBeenCalled();
    expect(jobs.unlock).not.toHaveBeenCalled();
  });
  it('runs three independent checks and releases its own token',async()=>{
    expect((await request()).status).toBe(200);
    for(const fn of [jobs.alerts,jobs.moves,jobs.volumes]) expect(fn).toHaveBeenCalledOnce();
    const [key,token]=jobs.lock.mock.calls[0];
    expect(jobs.unlock).toHaveBeenCalledWith(expect.any(String),[key],[token]);
  });
  it('preserves other results on a rejected job and signals manual review',async()=>{
    jobs.alerts.mockRejectedValueOnce(new Error('stale'));
    const response=await request();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({alerts:null,volumes:{errors:0},mobility:{failed:0}});
    jobs.volumes.mockResolvedValueOnce({review:1,errors:0});
    expect((await request()).status).toBe(503);
    expect(jobs.unlock).toHaveBeenCalledTimes(2);
  });
});
