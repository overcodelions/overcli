// The start page's row of pills, with one more on the end: how the place's
// repos stand against their upstreams. A chat here reads those checkouts as
// they are on disk, so this is the moment to know, but most of the time the
// answer is "fine", and fine should take up one pill and no more.
//
// `always` keeps the pill when there is nothing to do, for a workspace: it is
// the one place its repos are seen together. A single repo, or a flow about to
// run in the main tree, only gets one when there is something to pull.

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { isEverydayProject } from '@shared/everydayProjects';
import { useStore } from '../store';
import { useRepoSyncStore } from '../repoSyncStore';
import { RefreshIcon, RepoSyncChart, useRepoSync } from './RepoSyncRows';

/// Moving between places shouldn't fetch the same repos over and over.
const FRESH_MS = 60_000;

/// How many commits each place's Sync button has already drawn the eye to, so
/// coming back to a place doesn't do it again.
const noticed = new Map<string, number>();

export function RepoSyncPillRow({
  paths,
  always = false,
  className = '',
  children,
}: {
  /// Repos to report on; empty for none, which leaves just the pills.
  paths: readonly string[];
  always?: boolean;
  className?: string;
  children?: ReactNode;
}) {
  const all = useStore((s) => s.projects);
  const key = paths.join('\n');
  const projects = useMemo(() => all.filter((p) => paths.includes(p.path) && !isEverydayProject(p)), [all, key]);
  const [open, setOpen] = useState(false);
  const { rows, ready, held, unsure, outcome, checking, syncing, fetchedLabel, summary } = useRepoSync(projects);
  const { refresh, sync } = useRepoSyncStore.getState();
  const repoPaths = projects.map((p) => p.path);

  useEffect(() => {
    setOpen(false);
    void refresh(repoPaths, { maxAgeMs: FRESH_MS });
  }, [key]);

  // One ring when there is more to pull than last time, then still. Falling
  // behind is an everyday thing; a button that kept flashing would be ignored.
  const waiting = rows.reduce((n, r) => n + (ready.includes(r.project.path) ? (r.entry.status?.behind ?? 0) : 0), 0);
  const [ring, setRing] = useState(0);
  useEffect(() => {
    if (waiting > (noticed.get(key) ?? 0)) setRing((n) => n + 1);
    noticed.set(key, waiting);
  }, [key, waiting]);

  const shown = rows.length > 0 && (always || syncing || outcome || ready.length > 0);
  if (!shown && !children) return null;
  return (
    <div className={className}>
      <div className={'flex flex-wrap items-center gap-2 text-xs text-ink-muted ' + (children ? 'justify-center' : '')}>
        {children}
        {shown && (
          <button
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            title={fetchedLabel ? `${fetchedLabel[0].toUpperCase()}${fetchedLabel.slice(1)}` : undefined}
            className={
              'flex items-center gap-1.5 whitespace-nowrap rounded-full border border-card bg-card-strong px-2.5 py-1 text-xs hover:text-ink ' +
              (ready.length > 0 || held || syncing ? 'text-ink' : '')
            }
          >
            <PillIcon state={syncing || checking ? 'working' : ready.length > 0 ? 'ready' : held ? 'held' : unsure ? 'unsure' : 'current'} />
            <span aria-live="polite">{summary}</span>
          </button>
        )}
        {shown && ready.length > 0 && !syncing && (
          <button
            onClick={() => {
              // Open to watch it, and to see any that git turned down.
              setOpen(true);
              void sync(ready);
            }}
            className="relative whitespace-nowrap rounded-full border border-transparent bg-accent px-3 py-1 text-xs font-semibold text-white hover:opacity-90 dark:text-[#14141a]"
          >
            {rows.length === 1 ? 'Sync' : `Sync ${ready.length}`}
            {ring > 0 && <span key={ring} className="sync-ring pointer-events-none absolute inset-0 rounded-full" aria-hidden />}
          </button>
        )}
      </div>
      {shown && open && (
        <div className="mt-3 rounded-xl bg-card-strong px-5 pb-3 pt-4 text-left">
          <RepoSyncChart rows={rows} />
          <button
            onClick={() => void refresh(repoPaths)}
            disabled={checking || syncing}
            className="mt-2.5 block text-xs text-ink-faint hover:text-ink focus:outline-none focus-visible:text-ink focus-visible:underline disabled:hover:text-ink-faint"
          >
            {checking ? 'Fetching' : fetchedLabel ? `F${fetchedLabel.slice(1)}, check again` : 'Check again'}
          </button>
        </div>
      )}
    </div>
  );
}

function PillIcon({ state }: { state: 'working' | 'ready' | 'held' | 'unsure' | 'current' }) {
  if (state === 'working') {
    return (
      <span className="text-ink-faint">
        <RefreshIcon spinning />
      </span>
    );
  }
  const [tone, d] = {
    ready: ['text-accent', 'M8 3v10M4 9l4 4 4-4'],
    held: ['text-amber-600 dark:text-amber-400', 'M8 3v10M4 9l4 4 4-4'],
    unsure: ['text-ink-faint', 'M4 8h8'],
    current: ['text-green-600 dark:text-green-400', 'M3.5 8.5l3 3 6-7'],
  }[state];
  return (
    <svg viewBox="0 0 16 16" className={'h-3.5 w-3.5 ' + tone} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={d} />
    </svg>
  );
}
