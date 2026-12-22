import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';
import { LinodeClient } from '@/lib/services/linode/client';

describe('provider request options', () => {
  beforeEach(() => {
    vi.stubEnv('LINODE_TOKEN', 'test-only');
    vi.spyOn(axios, 'request').mockResolvedValue({ data: {} });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('keeps per-request event filters alongside the configured authentication headers', async () => {
    await LinodeClient.get('/account/events', {
      headers: { 'X-Filter': '{"entity.id":123}', Authorization: 'ignored' },
    });
    expect(axios.request).toHaveBeenCalledWith(expect.objectContaining({
      headers: { 'X-Filter': '{"entity.id":123}', Authorization: 'Bearer test-only', 'Content-Type': 'application/json' },
    }));
  });

  it('does not replay a billable creation on an ambiguous response', async () => {
    vi.mocked(axios.request).mockRejectedValue({ code: 'TIMEOUT', retryable: true, message: 'no reply' });
    await expect(LinodeClient.post('/linode/instances', {})).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(axios.request).toHaveBeenCalledTimes(1);
  });

  it('does not automatically reissue a power request on a lost reply', async () => {
    vi.mocked(axios.request).mockRejectedValue({ code: 'TIMEOUT', retryable: true, message: 'no reply' });
    await expect(LinodeClient.request('POST', '/linode/instances/72/reboot', {}, { retry: false }))
      .rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(axios.request).toHaveBeenCalledTimes(1);
    expect(axios.request).toHaveBeenCalledWith(expect.not.objectContaining({ retry: false }));
  });
});
