import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/v1/compute/instances/[instanceId]/network/route';
import { OpenAPIRegistry, OpenApiGeneratorV3 } from '@asteasolutions/zod-to-openapi';
import { registerComputePaths } from '@/lib/openapi/paths/compute';

const mocks = vi.hoisted(() => ({ network: vi.fn(), maybeSingle: vi.fn() }));
vi.mock('@/lib/services/compute/providers/linode/network', () => ({ readInstanceNetwork: mocks.network }));
vi.mock('@/lib/api-auth', () => ({
  authenticateApiRequest: () => ({ authenticated: true, userId: 'owner' }),
  getRateLimitConfig: () => ({ limit: 10, windowMs: 60000 }),
}));
vi.mock('@/lib/cooldown/userbased', () => ({ limitByUser: () => ({ allowed: true }) }));
vi.mock('@/lib/supabase/server', () => ({
  createWorkerClient: () => ({
    from: () => ({ select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), maybeSingle: mocks.maybeSingle }),
  }),
}));

function request() {
  return GET(new NextRequest('https://example.org/api/v1/compute/instances/8/network'), {
    params: Promise.resolve({ instanceId: '8' }),
  });
}

describe('v1 instance network', () => {
  it('uses the existing ownership check before requesting provider data', async () => {
    mocks.maybeSingle.mockResolvedValueOnce({ data: { owner_id: 'other-owner', provider: 'linode', linode_id: 75 } });
    expect((await request()).status).toBe(403);
    expect(mocks.network).not.toHaveBeenCalled();
  });

  it('returns the common network payload inside the public data envelope', async () => {
    const data = { addresses: null, observed_at: '2026-01-03T00:00:00Z', transfer_used_bytes: 213 };
    mocks.maybeSingle.mockResolvedValueOnce({ data: { owner_id: 'owner', provider: 'linode', linode_id: 75 } });
    mocks.network.mockResolvedValueOnce(data);
    const response = await request();
    expect(response.status).toBe(200);
    expect(mocks.network).toHaveBeenCalledWith(75);
    expect(await response.json()).toEqual({ data });
  });

  it('publishes the endpoint and API response schema', () => {
    const registry = new OpenAPIRegistry();
    registerComputePaths(registry);
    const doc = new OpenApiGeneratorV3(registry.definitions).generateDocument({
      openapi: '3.0.3', info: { title: 'Compute', version: '1' },
    });
    const operation = doc.paths['/api/v1/compute/instances/{instanceId}/network']?.get;
    expect(operation?.responses['502']).toBeDefined();
    expect(JSON.stringify(operation?.responses['200'])).toContain('transfer_used_bytes');
  });
});
