// overgo's doorway on the title bar, from every tab.
//
// Signed in to an org: a pill naming it, with a health dot and what waits on
// you there, that opens onto those items and the overgo tab. Never signed in
// to one: a quiet "Try overgo" invite in the same spot, so nothing moves
// once you connect. "Not now" puts the invite away for good; overgo then
// lives in Settings only. A tab of its own appears only once you have
// connected (see TitleBar).

import { useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../../../store';
import { useWorkersStore } from '../../../workersStore';
import { navigateToTab } from '../../../navHistory';
import { useOrgTab, type OrgSelection } from './orgTabStore';

const INVITE_KEY = 'overcli.overgoInvite.dismissed';
const REFRESH_MS = 2 * 60_000;
const FOCUS_GAP_MS = 30_000;

/// Open the overgo tab: its home, or one worker (and run) on it.
export function openOvergo(selection: OrgSelection | null = null): void {
  navigateToTab(
    () => {
      useWorkersStore.getState().selectWorker(null);
      useWorkersStore.getState().showOrgServers();
      useOrgTab.getState().select(selection);
      useStore.getState().setDetailMode('workers');
    },
    { rememberForChat: true },
  );
}

/// Everything on every org server waiting on you, one count.
export function useOvergoNeedsYou(): number {
  const waiting = useOrgTab((s) => s.waiting);
  const proposals = useOrgTab((s) => s.proposals);
  const desktop = useOrgTab((s) => s.desktop);
  return useMemo(
    () => [waiting, proposals, desktop].reduce((n, m) => n + Object.values(m).reduce((k, list) => k + list.length, 0), 0),
    [waiting, proposals, desktop],
  );
}

interface NeedsItem {
  key: string;
  workerName: string;
  text: string;
  kind: string;
  at: number;
  open: () => void;
}

export function OvergoPill() {
  const servers = useOrgTab((s) => s.servers);
  const loaded = useOrgTab((s) => s.loaded);
  const errors = useOrgTab((s) => s.errors);
  const waiting = useOrgTab((s) => s.waiting);
  const proposals = useOrgTab((s) => s.proposals);
  const desktop = useOrgTab((s) => s.desktop);
  const openSheet = useStore((s) => s.openSheet);
  const total = useOvergoNeedsYou();
  const [open, setOpen] = useState(false);
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(INVITE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const ref = useRef<HTMLDivElement>(null);
  const connected = servers.length > 0;

  // The badge has to be true from Chat too, not only once the overgo tab has
  // been opened. The tab keeps itself fresher (every minute) while it's open.
  // The first look is the full one (the servers, their health). After that
  // only what the badge counts is asked for, not while the window is hidden,
  // and not again within half a minute of the last answer: focus fires on
  // every switch back to the app.
  useEffect(() => {
    void useOrgTab.getState().refresh();
    if (!connected) return;
    let last = Date.now();
    const refresh = () => {
      const now = Date.now();
      const fresh = Math.max(last, useOrgTab.getState().refreshedAt ?? 0);
      if (document.hidden || now - fresh < FOCUS_GAP_MS) return;
      last = now;
      void useOrgTab.getState().refreshNeeds();
    };
    window.addEventListener('focus', refresh);
    const timer = window.setInterval(refresh, REFRESH_MS);
    return () => {
      window.removeEventListener('focus', refresh);
      window.clearInterval(timer);
    };
  }, [connected]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const items = useMemo<NeedsItem[]>(() => {
    const out: NeedsItem[] = [];
    for (const s of servers) {
      for (const w of waiting[s.id] ?? []) {
        out.push({
          key: `q:${s.id}:${w.runId}:${w.stepId}`,
          workerName: w.workerName,
          text: w.question || w.title,
          kind: w.kind,
          at: w.since,
          open: () => openOvergo({ serverId: s.id, workerId: w.workerId, runId: w.runId }),
        });
      }
      for (const p of proposals[s.id] ?? []) {
        out.push({
          key: `p:${s.id}:${p.batchId}`,
          workerName: p.workerName,
          text: `proposes ${p.items.length} thing${p.items.length === 1 ? '' : 's'} to do`,
          kind: 'proposal',
          at: p.at,
          open: () => openOvergo({ serverId: s.id, workerId: p.workerId }),
        });
      }
      for (const d of desktop[s.id] ?? []) {
        out.push({
          key: `d:${s.id}:${d.id}`,
          workerName: d.workerName,
          text: d.task,
          kind: 'for your desktop',
          at: d.at,
          open: () => openOvergo({ serverId: s.id, workerId: d.workerId }),
        });
      }
    }
    return out.sort((a, b) => b.at - a.at);
  }, [servers, waiting, proposals, desktop]);

  // Nothing until the first look: an invite that flashes up and then turns
  // into the connected pill is worse than a beat of nothing.
  if (!loaded && !connected) return null;

  if (!connected) {
    if (dismissed) return null;
    const notNow = () => {
      try {
        localStorage.setItem(INVITE_KEY, '1');
      } catch {
        // best-effort
      }
      setDismissed(true);
      setOpen(false);
    };
    return (
      <div ref={ref} className="relative mr-1">
        <button
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          title="overgo: run your workers on your team's servers"
          className="h-6 px-2.5 rounded-full text-xs flex items-center gap-1.5 border border-dashed border-violet-400/50 text-violet-700 dark:text-violet-200 hover:bg-violet-400/10"
        >
          <OvergoGlyph />
          Try overgo
        </button>
        {open && (
          <div className="absolute right-0 top-8 z-50 w-[340px] rounded-xl border border-card-strong bg-surface-elevated p-4 shadow-xl">
            <div className="text-sm font-semibold text-ink">Your workers, on your team's servers</div>
            <p className="mt-1.5 text-xs leading-relaxed text-ink-muted">
              overgo runs the workers you build here around the clock, shares them with your team, and brings their
              questions back to you, even while this Mac is asleep.
            </p>
            <ul className="mt-3 flex flex-col gap-1.5 text-xs text-ink">
              {[
                'Schedules keep running when you close the lid',
                'Share a worker with your team',
                'Answer its questions from here, Slack or the web',
              ].map((t) => (
                <li key={t} className="flex gap-2">
                  <span aria-hidden className="text-emerald-500">✓</span>
                  {t}
                </li>
              ))}
            </ul>
            <div className="mt-4 flex items-center gap-2">
              <button
                onClick={() => {
                  setOpen(false);
                  openSheet({ type: 'settings', section: 'org' });
                }}
                className="rounded-md bg-accent px-3 py-1.5 text-xs font-semibold text-white hover:opacity-90"
              >
                Connect to an org
              </button>
              <a
                href="https://getovergo.com"
                target="_blank"
                rel="noreferrer"
                className="rounded-md border border-card-strong px-3 py-1.5 text-xs text-ink hover:bg-card-strong"
              >
                What's overgo? ↗
              </a>
              <div className="flex-1" />
              <button onClick={notNow} className="px-1 py-1.5 text-xs text-ink-muted hover:text-ink">
                Not now
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }

  const signedOut = servers.every((s) => !s.tokenConfigured);
  const troubled = !signedOut && servers.some((s) => errors[s.id]);
  const name = servers.length === 1 ? servers[0].me?.org || servers[0].name || 'your org' : `${servers.length} orgs`;
  const dot = signedOut ? 'bg-ink-faint' : troubled ? 'bg-amber-400' : 'bg-emerald-400';
  const health = signedOut ? 'Signed out' : troubled ? "Can't reach every server" : 'Connected';
  const now = Date.now();

  return (
    <div ref={ref} className="relative mr-1">
      <button
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        title={`overgo · ${name} · ${health}`}
        className="h-6 px-2.5 rounded-full text-xs flex items-center gap-1.5 border border-card-strong bg-card-strong/60 text-ink-muted hover:text-ink"
      >
        <span aria-hidden className={'w-1.5 h-1.5 rounded-full ' + dot} />
        <span>overgo · {name}</span>
        {signedOut ? (
          <span className="text-ink-faint">· sign in</span>
        ) : (
          total > 0 && <span className="font-semibold text-amber-600 dark:text-amber-300">· {total} need{total === 1 ? 's' : ''} you</span>
        )}
      </button>
      {open && (
        <div className="absolute right-0 top-8 z-50 w-[380px] overflow-hidden rounded-xl border border-card-strong bg-surface-elevated shadow-xl">
          <div className="flex items-center gap-2.5 border-b border-card px-4 py-3">
            <span className="flex h-7 w-7 items-center justify-center rounded-md bg-violet-500/20 text-xs font-bold text-violet-700 dark:text-violet-200">
              {name.charAt(0).toUpperCase()}
            </span>
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-semibold text-ink">{name}</div>
              <div className={'text-[11px] ' + (signedOut ? 'text-ink-faint' : troubled ? 'text-amber-600 dark:text-amber-300' : 'text-emerald-600 dark:text-emerald-400')}>
                {health}
              </div>
            </div>
          </div>
          {signedOut ? (
            <div className="px-4 py-3 text-xs text-ink-muted">Your org's workers are still there. Sign in again to see them.</div>
          ) : items.length === 0 ? (
            <div className="px-4 py-3 text-xs text-ink-muted">Nothing waits on you there.</div>
          ) : (
            <div className="py-1">
              <div className="px-4 pb-1 pt-2 text-[10px] uppercase tracking-wider text-ink-faint">Needs you</div>
              {items.slice(0, 5).map((it) => (
                <button
                  key={it.key}
                  onClick={() => {
                    setOpen(false);
                    it.open();
                  }}
                  className="flex w-full items-start gap-2 px-4 py-1.5 text-left hover:bg-card-strong"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs text-ink">
                      <span className="font-semibold">{it.workerName}</span> {it.text}
                    </div>
                    <div className="text-[11px] text-ink-faint">
                      {it.kind} · {ago(now - it.at)}
                    </div>
                  </div>
                </button>
              ))}
              {items.length > 5 && <div className="px-4 py-1 text-[11px] text-ink-faint">and {items.length - 5} more on the overgo tab</div>}
            </div>
          )}
          <div className="border-t border-card p-1.5">
            {signedOut ? (
              <MenuRow label="Sign in" onClick={() => { setOpen(false); openSheet({ type: 'settings', section: 'org' }); }} />
            ) : (
              <>
                <MenuRow label="Open overgo" onClick={() => { setOpen(false); openOvergo(); }} />
                {servers.map((s) => (
                  <a
                    key={s.id}
                    href={s.url}
                    target="_blank"
                    rel="noreferrer"
                    onClick={() => setOpen(false)}
                    className="flex w-full rounded-md px-2.5 py-1.5 text-xs text-ink hover:bg-card-strong"
                  >
                    Open {servers.length > 1 ? (s.me?.org || s.name || s.url) : 'the web console'} ↗
                  </a>
                ))}
              </>
            )}
            <MenuRow label="overgo settings" onClick={() => { setOpen(false); openSheet({ type: 'settings', section: 'org' }); }} />
          </div>
        </div>
      )}
    </div>
  );
}

function MenuRow({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button onClick={onClick} className="flex w-full rounded-md px-2.5 py-1.5 text-left text-xs text-ink hover:bg-card-strong">
      {label}
    </button>
  );
}

function ago(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

export function OvergoGlyph() {
  return (
    <svg width="12" height="12" viewBox="0 0 14 14" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round">
      <rect x="5" y="1.6" width="4" height="3" rx="0.6" />
      <rect x="1.4" y="9.4" width="4" height="3" rx="0.6" />
      <rect x="8.6" y="9.4" width="4" height="3" rx="0.6" />
      <path d="M7 4.6v2.4M3.4 9.4V7h7.2v2.4" />
    </svg>
  );
}
