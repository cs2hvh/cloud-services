'use client';

import { useEffect, useState, useRef, useCallback } from 'react';
import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { toast } from 'sonner';
import { createClient } from '@/lib/supabase/client';
import { copyToClipboard as safeCopyToClipboard } from '@/lib/utils/safe-clipboard';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { ActivityTab } from './_components/vm-controls';
import { AccessPanel } from './_components/vm-access-panel';
import { VpsStorageTab } from './_components/vps-storage-tab';
import { useVMMetrics } from '@/hooks/use-vm-metrics';
import { ArrowLeft, Server } from 'lucide-react';

import { type ServerData, tabsForServer, getAccessInfo } from './_components/types';
import { HOURS_IN_MONTH } from '@/lib/pricing/hours';
import { VpsHeader } from './_components/vps-header';
import { VpsStatsRow } from './_components/vps-stats-row';
import { VpsOverviewTab } from './_components/vps-overview-tab';
import { VpsMonitoringTab } from './_components/vps-monitoring-tab';
import { VpsConsoleTab } from './_components/vps-console-tab';
import { VpsNetworkingTab } from './_components/vps-networking-tab';
import { VpsSettingsTab } from './_components/vps-settings-tab';
import { LinodeBackupsTab } from './_components/linode-backups-tab';

const MONO = 'font-[var(--font-geist-mono),ui-monospace,monospace]';

export default function VMDetailPage() {
  const params = useParams();
  const router = useRouter();
  const serverId = Number(params.id);

  const [server, setServer] = useState<ServerData | null>(null);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState('overview');
  const [loadError, setLoadError] = useState('');
  const [actingPower, setActingPower] = useState(false);
  const [pendingPower, setPendingPower] = useState<'start' | 'stop' | 'reboot' | null>(null);
  const [destroying, setDestroying] = useState(false);
  const [confirmName, setConfirmName] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [editName, setEditName] = useState('');
  const [showRenameInput, setShowRenameInput] = useState(false);
  const [consoleState, setConsoleState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [consoleWsPath, setConsoleWsPath] = useState<string | null>(null);
  const [consoleVncPassword, setConsoleVncPassword] = useState<string | null>(null);
  const [consoleLishUrl, setConsoleLishUrl] = useState<string | null>(null);
  const [consoleError, setConsoleError] = useState<string | null>(null);

  const supabase = createClient();
  const channelRef = useRef<ReturnType<typeof supabase.channel> | null>(null);

  const vmMetrics = useVMMetrics({
    serverId,
    enabled: !!server && server.status === 'running',
    refreshInterval: 15_000,
  });

  /* ─── data fetching ─────────────────────────────────── */

  const fetchServer = useCallback(async () => {
    try {
      const { data: session } = await supabase.auth.getSession();
      const token = session?.session?.access_token;
      const res = await fetch(`/api/services/compute/vms/${serverId}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      const text = await res.text();
      let json: Record<string, unknown>;
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        json = {};
      }
      if (!text || !res.ok || !json.ok) {
        console.error('[fetchServer] HTTP', res.status, text?.slice(0, 200));
        throw new Error('Unable to load server details. Please refresh the page.');
      }
      setServer(json.server as ServerData);
      setLoadError('');
    } catch (err) {
      console.error(err);
      setLoadError('Server details could not be refreshed.');
    } finally {
      setLoading(false);
    }
  }, [serverId, supabase]);

  useEffect(() => {
    fetchServer();

    const channel = supabase
      .channel(`vm-detail-${serverId}`)
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'servers', filter: `id=eq.${serverId}` },
        (payload) => {
          const rec = payload.new as ServerData;
          setServer((prev) => (prev ? { ...prev, ...rec } : prev));
        }
      )
      .on(
        'postgres_changes',
        { event: 'DELETE', schema: 'public', table: 'servers', filter: `id=eq.${serverId}` },
        (payload) => {
          if (Number(payload.old?.id) !== serverId) return;
          toast.success('Server has been destroyed');
          router.push('/dashboard/services/compute/vps');
        }
      )
      .subscribe();

    channelRef.current = channel;
    return () => { channel.unsubscribe(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverId]);

  useEffect(() => {
    if (!server) return;
    const syncHash = () => {
      const tab = window.location.hash.slice(1);
      setActiveTab(tabsForServer(server).some(item => item.value === tab) ? tab : 'overview');
    };
    syncHash();
    window.addEventListener('hashchange', syncHash);
    return () => window.removeEventListener('hashchange', syncHash);
  }, [server?.id, server?.provider]);

  function selectTab(value: string) {
    setActiveTab(value);
    if (window.location.hash !== '#' + value) window.history.pushState(null, '', '#' + value);
  }

  // Refresh reads only. An accepted power request must never be resubmitted
  // automatically. Seeing an unchanged running state cannot prove a reboot.
  useEffect(() => {
    if (!pendingPower) return;
    if ((pendingPower === 'start' && server?.status === 'running') ||
        (pendingPower === 'stop' && server?.status === 'stopped')) {
      setPendingPower(null);
      return;
    }
    const timer = window.setTimeout(() => {
      setPendingPower(null);
      toast.info('Check activity for the latest power operation result.');
    }, 120_000);
    const poll = window.setInterval(() => {
      if (!document.hidden) void fetchServer();
    }, 10_000);
    return () => { window.clearTimeout(timer); window.clearInterval(poll); };
  }, [pendingPower, server?.status, fetchServer]);

  /* ─── actions ───────────────────────────────────────── */

  async function getAuthHeaders() {
    const { data } = await supabase.auth.getSession();
    const token = data?.session?.access_token;
    return {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  }

  const powerAction = async (action: 'start' | 'stop' | 'reboot') => {
    setActingPower(true);
    try {
      const headers = await getAuthHeaders();
      const res = await fetch('/api/services/compute/vms/power', {
        method: 'POST',
        headers,
        body: JSON.stringify({ serverId, action }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.ok) {
        toast.error(json.error || 'Could not confirm the power request. Check the server status.');
        return;
      }
      if (res.status === 202 || json.pending) setPendingPower(action);
      else toast.success(action === 'start' ? 'Server started' : action === 'stop' ? 'Server stopped' : 'Server restarted');
      await fetchServer();
    } catch {
      toast.error(`Could not ${action} server. Please try again.`);
    } finally {
      setActingPower(false);
    }
  };

  const renameServer = async () => {
    if (!editName.trim()) return;
    setRenaming(true);
    try {
      const headers = await getAuthHeaders();
      const res = await fetch(`/api/services/compute/vms/${serverId}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ name: editName.trim() }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.ok) throw new Error('failed');
      toast.success('Server renamed');
      setShowRenameInput(false);
      await fetchServer();
    } catch {
      toast.error('Could not rename server. Please try again.');
    } finally {
      setRenaming(false);
    }
  };

  const destroyServer = async () => {
    if (confirmName !== server?.name) {
      toast.error('Name does not match');
      return;
    }
    setDestroying(true);
    try {
      const headers = await getAuthHeaders();
      const res = await fetch(`/api/services/compute/vms/${serverId}`, {
        method: 'DELETE',
        headers,
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.ok) {
        setDestroying(false);
        toast.error(json.error || 'Could not remove the server. Refresh its status before retrying.');
        return;
      }
      if (json.cleanupPending) toast.warning('Server removed. Billing cleanup is pending.');
      else toast.success('Server removed');
      router.push('/dashboard/services/compute/vps');
    } catch {
      toast.error('Could not destroy server. Please try again.');
      setDestroying(false);
    }
  };

  const copyToClipboard = async (text: string, label: string) => {
    try {
      if (!await safeCopyToClipboard(text)) throw new Error('Clipboard unavailable');
      toast.success(`${label} copied`);
    } catch {
      toast.error(`Failed to copy ${label}`);
    }
  };

  const handleLaunchConsole = async () => {
    if (!server) return;
    setConsoleState('loading');
    setConsoleError(null);
    try {
      const headers = await getAuthHeaders();
      const res = await fetch(`/api/services/compute/vms/${server.id}/console`, {
        method: 'POST',
        headers,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error('failed');
      if (data.console.kind === 'lish') {
        // Linode-backed server — weblish terminal over the Lish websocket.
        if (!data.console.weblishUrl) throw new Error('no weblish url');
        setConsoleLishUrl(data.console.weblishUrl);
        setConsoleWsPath(null);
        setConsoleVncPassword(null);
      } else {
        setConsoleWsPath(data.console.wsPath);
        setConsoleVncPassword(data.console.ticket);
        setConsoleLishUrl(null);
      }
      setConsoleState('ready');
    } catch {
      setConsoleError('Could not open console. Make sure the server is running.');
      setConsoleState('error');
    }
  };

  /* ─── loading / not found ───────────────────────────── */

  if (loading) {
    return (
      <PageShell>
        <div className="mb-6 flex items-center gap-3">
          <Link href="/dashboard/services/compute/vps" className="text-white/40 hover:text-white transition-colors">
            <ArrowLeft className="h-4 w-4" />
          </Link>
          <div className="h-5 w-32 bg-white/[0.06] animate-pulse" />
        </div>
        <div className="space-y-3">
          {[1, 2, 3].map((i) => (
            <div key={i} className="h-24 border border-white/[0.06] bg-[#111216] animate-pulse" />
          ))}
        </div>
      </PageShell>
    );
  }

  if (!server) {
    return (
      <PageShell>
        <div className="flex flex-col items-center justify-center py-24">
          <Server className="mb-4 h-12 w-12 text-white/20" />
          <h2 className="text-base font-semibold text-white">Unable to load server</h2>
          <p className="mt-2 text-sm text-zinc-400">Check your connection and account access.</p>
          <button type="button" className="mt-4 text-sm text-sky-300" onClick={fetchServer}>Retry</button>
          <Link
            href="/dashboard/services/compute/vps"
            className={`${MONO} mt-6 inline-flex h-9 items-center gap-2 px-4 border border-white/[0.1] bg-transparent text-[11px] uppercase tracking-[0.14em] text-white/75 hover:text-white hover:bg-white/[0.04] transition-colors`}
          >
            <ArrowLeft className="h-3.5 w-3.5" /> Back to VPS
          </Link>
        </div>
      </PageShell>
    );
  }

  /* ─── derived state ─────────────────────────────────── */

  const isRunning = server.status === 'running';
  const isProvisioning = server.status === 'provisioning';
  const isFailed = server.status === 'failed' || server.status === 'error';
  const monthlyCost = server.monthly_cost ?? (server.hourly_cost || 0) * HOURS_IN_MONTH;
  const uptimeSeconds = !vmMetrics.error && isRunning ? vmMetrics.metrics?.uptime : null;
  const uptime = uptimeSeconds && uptimeSeconds > 0
    ? `${Math.floor(uptimeSeconds / 86400)}d ${Math.floor(uptimeSeconds / 3600) % 24}h ${Math.floor(uptimeSeconds / 60) % 60}m`
    : '';
  const dailyCost = (server.hourly_cost || 0) * 24;
  const { isRDP, user: sshUser } = getAccessInfo(server.os, server.provider);
  const accessCmd = !server.ip ? '' : isRDP ? `${server.ip}:3389` : `ssh ${sshUser}@${server.ip}`;
  const memGB = Math.round(server.memory_mb / 1024);

  /* ─── render ────────────────────────────────────────── */

  return (
    <PageShell>
      {loadError && <div role="alert" className="mb-5 rounded-lg border border-amber-400/20 px-4 py-3 text-sm text-amber-200">
        {loadError} <button type="button" className="ml-2 underline" onClick={fetchServer}>Retry</button>
      </div>}
      <VpsHeader
        server={server}
        uptime={uptime}
        actingPower={actingPower || pendingPower !== null}
        memGB={memGB}
        monthlyCost={monthlyCost}
        accessCmd={accessCmd}
        onPowerAction={powerAction}
        onConsole={() => selectTab('console')}
      />
      {pendingPower && <div role="status" className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-sky-400/20 bg-sky-400/5 px-4 py-3 text-sm text-sky-200">
        {pendingPower === 'reboot' ? 'Restart' : pendingPower === 'stop' ? 'Shutdown' : 'Start'} requested. Showing the last confirmed state.
        {server.provider === 'linode' && <button type="button" className="underline" onClick={() => selectTab('activity')}>View activity</button>}
      </div>}

      <VpsStatsRow
        server={server}
        isRunning={isRunning}
        vmMetrics={vmMetrics.error ? null : vmMetrics.metrics}
        history={vmMetrics.history}
        memGB={memGB}
        monthlyCost={monthlyCost}
      />

      <Tabs value={activeTab} onValueChange={selectTab} className="w-full min-w-0 mt-6" activationMode="manual">
        <select aria-label="Server management" className="sm:hidden mb-3 h-11 rounded-lg border border-white/15 px-3 font-medium bg-[#101216] text-zinc-100" value={activeTab} onChange={event => selectTab(event.target.value)}>
          {tabsForServer(server).map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
        </select>
        <TabsList aria-label="Server management" className="hidden sm:flex mb-4 h-auto w-full justify-start gap-1 overflow-x-auto rounded-none border-b border-white/10 bg-transparent p-0">
          {tabsForServer(server).map(({ value, label, icon: Icon }) => (
            <TabsTrigger key={value} value={value}
              className="h-12 flex-none gap-2 rounded-none border-0 border-b-2 border-transparent px-3 text-[13px] font-medium text-zinc-400 hover:text-zinc-100 data-[state=active]:border-sky-400 data-[state=active]:bg-transparent data-[state=active]:text-sky-300 data-[state=active]:shadow-none dark:data-[state=active]:bg-transparent dark:data-[state=active]:border-sky-400 dark:data-[state=active]:text-sky-300">
              <Icon aria-hidden size={15}/>{label}
            </TabsTrigger>
          ))}
        </TabsList>
        <div>
          <TabsContent value="overview" className="mt-0">
            <VpsOverviewTab
              server={server}
              isRunning={isRunning}
              isProvisioning={isProvisioning}
              isFailed={isFailed}
              isRDP={isRDP}
              accessCmd={accessCmd}
              memGB={memGB}
              monthlyCost={monthlyCost}
              dailyCost={dailyCost}
              copyToClipboard={copyToClipboard}
              onTab={selectTab}
              onResize={() => selectTab('settings')}
            />
          </TabsContent>

          <TabsContent value="monitoring" className="mt-0">
            {server.provider === 'linode' && <div className="mb-5"><AccessPanel key={server.id} id={server.id} alerts /></div>}
            <VpsMonitoringTab
              server={server}
              isRunning={isRunning}
              metrics={vmMetrics.metrics}
              history={vmMetrics.history}
              loading={vmMetrics.loading}
              error={vmMetrics.error}
              onRefetch={vmMetrics.refetch}
            />
          </TabsContent>

          <TabsContent value="console" className="mt-0">
            <VpsConsoleTab
              server={server}
              isRunning={isRunning}
              consoleState={consoleState}
              consoleWsPath={consoleWsPath}
              consoleVncPassword={consoleVncPassword}
              consoleLishUrl={consoleLishUrl}
              consoleError={consoleError}
              onLaunchConsole={handleLaunchConsole}
            />
          </TabsContent>

          {server.provider === 'linode' && (
            <TabsContent value="backups" className="mt-0">
              <LinodeBackupsTab server={server} />
            </TabsContent>
          )}

          {server.provider === 'linode' && <>
            <TabsContent value="activity" className="mt-0"><ActivityTab server={server} /></TabsContent>
            <TabsContent value="storage" className="mt-0"><VpsStorageTab server={server} onRefresh={fetchServer}/></TabsContent>
          </>}

          <TabsContent value="networking" className="mt-0">
            <VpsNetworkingTab
              key={server.id}
              server={server}
              isRunning={isRunning}
              isRDP={isRDP}
              copyToClipboard={copyToClipboard}
              metrics={vmMetrics.error ? null : vmMetrics.metrics}
              history={vmMetrics.history}
            />
          </TabsContent>

          <TabsContent value="settings" className="mt-0">
            <VpsSettingsTab
              server={server}
              onRefresh={fetchServer}
              editName={editName}
              setEditName={setEditName}
              showRenameInput={showRenameInput}
              setShowRenameInput={setShowRenameInput}
              renaming={renaming}
              onRename={renameServer}
              confirmName={confirmName}
              setConfirmName={setConfirmName}
              destroying={destroying}
              onDestroy={destroyServer}
            />
          </TabsContent>
        </div>
      </Tabs>
    </PageShell>
  );
}

function PageShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-full min-w-0 bg-[#0a0a0b] text-zinc-100">
      <div className="@container mx-auto max-w-[1480px] min-w-0 px-4 py-6 sm:px-7 lg:px-10 lg:py-9">{children}</div>
    </div>
  );
}
