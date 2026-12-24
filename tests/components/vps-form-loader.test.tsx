import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import VPSFormLoader from '@/components/dashboard/compute/vps/form-loader';

vi.mock('@/components/dashboard/utils/loading', () => ({ LoadingSpinner: () => null }));
vi.mock('@/components/dashboard/compute/vps/linode', () => ({ default: () => <div>Deployment form</div> }));
vi.mock('@/components/dashboard/compute/vps/simple', () => ({ default: () => <div>Legacy form</div> }));

const load = vi.fn();
const catalog = (regions: object[]) => ({
  ok: true, json: async () => ({ ok: true, data: { provider: 'linode', regions } }),
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', load.mockReset());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('VM deployment catalog', () => {
  it('keeps loading through backoff and offers a working retry after failure', async () => {
    load.mockRejectedValue(new Error('offline'));
    render(<VPSFormLoader />);
    await act(() => vi.advanceTimersByTimeAsync(1500));
    expect(screen.getByRole('status')).toHaveTextContent('Loading server options');
    expect(screen.queryByText('No regions available')).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(load).toHaveBeenCalledTimes(4);
    expect(screen.getByRole('alert')).toHaveTextContent('Unable to load');
    load.mockResolvedValueOnce(catalog([{ id: 'r1' }]));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByText('Deployment form')).toBeInTheDocument();
  });

  it('distinguishes a successful empty catalog from a network failure', async () => {
    load.mockResolvedValueOnce(catalog([]));
    render(<VPSFormLoader />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByRole('alert')).toHaveTextContent('No regions available');
    expect(load).toHaveBeenCalledOnce();
  });

  it('cancels pending retries on navigation', async () => {
    load.mockRejectedValue(new Error('offline'));
    const { unmount } = render(<VPSFormLoader />);
    await act(() => vi.advanceTimersByTimeAsync(10));
    unmount();
    await act(() => vi.advanceTimersByTimeAsync(9000));
    expect(load).toHaveBeenCalledOnce();
    expect(load.mock.calls[0][1].signal.aborted).toBe(true);
  });
});
