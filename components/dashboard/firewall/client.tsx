'use client';

import { useEffect, useState } from 'react';

export const root = '/dashboard/services/firewall';
export const api = '/api/services/networking/firewalls';
export const field = 'h-10 min-w-0 w-full rounded-[3px] border border-white/15 bg-[#0d0e12] px-3 text-[13px] text-white placeholder:text-white/40 focus:border-[#0095ff]';

export function useInventory<T>(path: string, revision = 0) {
  const [read, setRead] = useState<{ key: string; data?: T; error?: string }>();
  const key = path + ':' + revision;
  useEffect(() => {
    const ctrl = new AbortController();
    fetch(path, { cache: 'no-store', signal: ctrl.signal }).then(async response => {
      const result = await response.json();
      if (!response.ok || !result.data) throw new Error(result.message || 'Firewall inventory is unavailable.');
      if (!ctrl.signal.aborted) setRead({ key, data: result.data });
    }).catch(error => {
      if (!ctrl.signal.aborted) setRead({ key, error: error instanceof Error ? error.message : 'Unable to load firewall inventory.' });
    });
    return () => ctrl.abort();
  }, [path, key]);
  return key === read?.key ? read : null;
}

export function Pending({ message, retry }: { message?: string; retry: () => void }) {
  return <div className="vm-panel flex flex-wrap items-center gap-3 p-5 text-sm text-zinc-300" role={message ? 'alert' : 'status'}>
    {message || 'Loading firewall inventory…'}
    {message && <button className="vm-command" onClick={retry}>Retry</button>}
  </div>;
}
