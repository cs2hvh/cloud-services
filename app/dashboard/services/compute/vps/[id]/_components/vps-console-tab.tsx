'use client';

import { useState } from 'react';
import dynamic from 'next/dynamic';
import { AlertCircle, LifeBuoy, Loader2, Monitor, RefreshCw, Terminal } from 'lucide-react';
import type { ServerData } from './types';

// Load browser-only viewer code only when a session is available.
const NoVncViewer = dynamic(() => import('./novnc-viewer').then(module => module.NoVncViewer), {
  ssr: false, loading: () => <p role="status" className="text-sm text-zinc-400">Loading display…</p>,
});
const LinodeWeblish = dynamic(() => import('./linode-weblish').then(module => module.LinodeWeblish), {
  ssr: false, loading: () => <p role="status" className="text-sm text-zinc-400">Loading terminal…</p>,
});

interface VpsConsoleTabProps {
  server: ServerData;
  isRunning: boolean;
  consoleState: 'idle' | 'loading' | 'ready' | 'error';
  consoleWsPath: string | null;
  consoleVncPassword: string | null;
  consoleLishUrl?: string | null;
  consoleError: string | null;
  onLaunchConsole: () => void;
}

const panel = 'min-w-0 rounded-xl border border-white/10 bg-[#101216] p-5 sm:p-6';
const title = 'flex items-center gap-2.5 text-base font-semibold tracking-tight text-zinc-100';
const muted = 'text-sm leading-relaxed text-zinc-400';
const primary = 'inline-flex min-h-10 w-full items-center justify-center gap-2 rounded-lg bg-sky-400 px-4 py-2 text-sm font-semibold text-slate-950 transition-colors hover:bg-sky-300 sm:w-auto';

type Disconnect = 'expired' | 'closed' | 'interrupted';
function sessionEnded(clean: boolean, reason?: string | null): Disconnect {
  if (/expired|timed? ?out|inactivity/i.test(reason ?? '')) return 'expired';
  return clean ? 'closed' : 'interrupted';
}

function SessionHelp({ serial }: { serial: boolean }) {
  return (
    <aside className={panel}>
      <h3 className={title}><LifeBuoy className="shrink-0 text-sky-300" size={18} />Connection help</h3>
      <ul className={`${muted} mt-3 list-disc space-y-2 pl-4 marker:text-zinc-600`}>
        <li>If the session expires, request a new one. You may need to sign in again.</li>
        <li>If the console stays blank, check that the server has finished starting. Try SSH or Remote Desktop if configured.</li>
        {serial && <li>After requesting rescue in Storage &amp; boot, look for the Finnix prompt. SSH is off by default in rescue mode. Contact support if you cannot reach the console.</li>}
      </ul>
    </aside>
  );
}

function SessionError({ ended, retry }: { ended?: Disconnect; retry: () => void }) {
  const message = ended === 'expired' ? 'Console session expired'
    : ended === 'closed' ? 'Console session ended'
      : ended === 'interrupted' ? 'Console connection lost' : 'Console unavailable';
  return (
    <section role="alert" className={`${panel} space-y-3`}>
      <h2 className={title}><AlertCircle size={18} className="shrink-0 text-amber-300" />{message}</h2>
      <p className={muted}>
        {ended ? 'Start a new session to reconnect. Closing a console connection does not stop the server.'
          : 'We couldn’t open a session. Check the server status and your connection, then try again.'}
      </p>
      <button type="button" className={primary} onClick={retry}>
        <RefreshCw size={16} />{ended ? 'Start new session' : 'Retry'}
      </button>
    </section>
  );
}

function Session({ server, serial, url, password, launch }: {
  server: ServerData; serial: boolean; url: string; password: string | null; launch: () => void;
}) {
  const [ended, setEnded] = useState<Disconnect | null>(null);
  // Session URLs and disconnect reasons may contain sensitive transport
  // details. Discard the old viewer and always request a fresh session.
  const disconnect = (clean: boolean, reason?: string) => setEnded(sessionEnded(clean, reason));
  if (ended) return <SessionError ended={ended} retry={launch} />;
  return (
    <section className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className={title}><Terminal size={18} className="text-sky-300" />{serial ? 'Serial console' : 'Display console'}</h2>
        <button type="button" onClick={launch} className="inline-flex min-h-9 items-center gap-2 rounded-lg border border-white/15 px-3 text-sm text-zinc-200 hover:bg-white/5">
          <RefreshCw size={14} />New session
        </button>
      </div>
      <div className="min-w-0 max-w-full overflow-x-auto rounded-lg">
        {serial ? (
          <LinodeWeblish wsUrl={url} serverName={server.name} onReconnect={launch} onDisconnect={disconnect} />
        ) : (
          <NoVncViewer wsUrl={url} vncPassword={password || undefined} serverName={server.name} onDisconnect={disconnect} />
        )}
      </div>
      <p className={muted}>
        {serial
          ? 'Click inside the terminal and press Enter to check for a prompt. Use the local account configured on this server if prompted.'
          : 'Click inside the display to send keyboard input. For a Windows sign-in prompt, use the toolbar’s Ctrl+Alt+Del control if required.'}
      </p>
    </section>
  );
}

export function VpsConsoleTab(props: VpsConsoleTabProps) {
  const { server, isRunning, consoleState, consoleWsPath, consoleLishUrl, consoleVncPassword, consoleError, onLaunchConsole } = props;
  const serial = server.provider === 'linode';
  const Icon = serial ? Terminal : Monitor;

  if (!isRunning) {
    return (
      <section className={panel}>
        <h2 className={title}><Monitor size={18} className="text-zinc-400" />Console unavailable</h2>
        <p className={`${muted} mt-2`}>{server.status === 'stopped'
          ? 'Start the server before opening a console session.'
          : 'The server must be running before a console session can be requested.'}</p>
      </section>
    );
  }
  if (consoleState === 'loading') {
    return (
      <div className={`${panel} flex items-center gap-3 text-sm text-zinc-300`} role="status">
        <Loader2 className="size-5 shrink-0 animate-spin text-sky-300" />Requesting a console session…
      </div>
    );
  }

  // A session response does not guarantee the browser socket can connect.
  // Never substitute the other viewer if this provider omitted its endpoint.
  const url = serial ? consoleLishUrl : consoleWsPath;
  const valid = url && (serial ? /^wss:\/\/[^/\s]+/i.test(url) : /^\/ws\/vnc\?token=[^&\s]+/.test(url));
  if (consoleState === 'ready' && valid && url) {
    return (
      <div className="min-w-0 space-y-4">
        <Session server={server} serial={serial} url={url} password={consoleVncPassword} launch={onLaunchConsole} />
        <SessionHelp serial={serial} />
      </div>
    );
  }

  return (
    <div className="@container min-w-0">
      <div className="grid min-w-0 gap-4 @min-[840px]:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
        {consoleState === 'idle' ? (
          <section className={`${panel} flex flex-col items-start gap-4`}>
            <h2 className={title}><Icon size={18} className="shrink-0 text-sky-300" />Browser console</h2>
            <div className="max-w-prose space-y-2">
              <p className="break-all text-xl font-semibold tracking-tight text-zinc-100">{server.name}</p>
              <p className={muted}>{serial
                ? 'Request a serial terminal in your browser. Access depends on console availability and your operating system’s serial settings.'
                : 'Request a browser session for the server display. What you see depends on its display and login settings.'}</p>
              <p className={muted}>Keep the session private. Sign out of the server when you finish.</p>
            </div>
            <button type="button" onClick={onLaunchConsole} className={`${primary} mt-auto`}><Icon size={16} />Launch Console</button>
          </section>
        ) : (
          <SessionError ended={sessionEnded(false, consoleError) === 'expired' ? 'expired' : undefined} retry={onLaunchConsole} />
        )}
        <SessionHelp serial={serial} />
      </div>
    </div>
  );
}
