// What the sidebar's sync popover and the start page share: the state of a set
// of repos, and the chart of how far behind they are.

import { useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { Project } from '@shared/types';
import { useRunningMap } from '../runnersStore';
import { useFlowsStore } from '../flowsStore';
import { agoLabel } from '../places';
import { awayFrom, isInUse, syncSummary, syncVerdict, type SyncVerdict } from '../repoSync';
import { occupiedNow, useRepoSyncStore, type RepoSyncEntry } from '../repoSyncStore';
import { Chevron, RepoSyncFix, StashedEdits } from './RepoSyncFix';

export interface RepoSyncRow {
  project: Project;
  entry: RepoSyncEntry;
  verdict: SyncVerdict | null;
  moved: number;
  /// Off its default branch; `why` when it can't be switched back now.
  away: ReturnType<typeof awayFrom>;
}

export function useRepoSync(projects: readonly Project[]) {
  // Only these repos' entries, so a background check elsewhere redraws nothing.
  const entries = useRepoSyncStore(useShallow((s) => projects.map((p) => s.repos[p.path])));
  // Read for the re-render: what is running decides what can sync.
  useRunningMap();
  useFlowsStore((s) => s.runs);
  const occupied = occupiedNow();

  const rows: RepoSyncRow[] = projects
    .map((project, i) => ({ project, entry: entries[i] ?? {} }))
    .filter((r) => r.entry.status?.isRepo !== false)
    .map(({ project, entry }) => ({
      project,
      entry,
      verdict: entry.status ? syncVerdict(entry.status, isInUse(project.path, entry.status, occupied)) : null,
      moved: entry.result?.ok ? entry.result.moved : 0,
      away: entry.status ? awayFrom(entry.status, isInUse(project.path, entry.status, occupied)) : null,
    }));
  const fetched = rows.map((r) => r.entry.fetchedAt).filter((t): t is number => !!t);
  return {
    rows,
    ready: rows.filter((r) => r.verdict?.kind === 'ready' && !r.entry.syncing).map((r) => r.project.path),
    heldBack: rows.filter((r) => r.verdict?.kind === 'skipped' && !!r.verdict.why).length,
    held: rows.some((r) => r.verdict?.kind === 'skipped' && !!r.verdict.why),
    unsure: rows.some((r) => !r.verdict || !!r.entry.status?.fetchError),
    /// Something happened here that the reader should get to see.
    outcome: rows.some((r) => r.moved > 0 || r.entry.result?.ok === false || !!r.entry.switched || !!r.entry.status?.setAside),
    checking: rows.some((r) => !!r.entry.checking),
    syncing: rows.some((r) => !!r.entry.syncing),
    /// The stalest repo's: the claim has to hold for all of them.
    fetchedLabel: fetched.length ? `fetched ${sinceLabel(Math.min(...fetched))}` : '',
    summary: syncSummary(
      rows.map((r) => ({
        behind: r.entry.status?.behind ?? 0,
        verdict: r.verdict,
        syncing: !!r.entry.syncing,
        switching: !!r.entry.switching,
        away: !!r.away,
        pending: !r.entry.checkedAt,
        moved: r.moved,
        unreachable: !!r.entry.status?.fetchError,
      })),
    ),
  };
}

/// How many commits this repo's bar stands for. Once synced it keeps the count
/// it had, so the order and the scale hold still while bars shrink.
const weight = (r: RepoSyncRow) => Math.max(r.entry.status?.behind ?? 0, r.moved);

/// Only the repos with something to say, longest bar first. The rest are one
/// line until asked for: thirty rows of "up to date" say nothing.
export function RepoSyncChart({
  rows,
  compact,
  onLeave,
}: {
  rows: readonly RepoSyncRow[];
  compact?: boolean;
  /// Something here took the reader elsewhere.
  onLeave?: () => void;
}) {
  const [showRest, setShowRest] = useState(false);
  /// The one held-back row that is open, and which of its lists it is in.
  const [opened, setOpened] = useState('');
  const fold = (key: string) => ({ open: opened === key, onToggle: () => setOpened(opened === key ? '' : key), onLeave });
  const telling = rows
    .filter((r) => weight(r) > 0 || r.entry.result?.ok === false || r.entry.status?.fetchError)
    .sort((a, b) => weight(b) - weight(a));
  const elsewhere = rows.filter((r) => r.away || r.entry.switched);
  const stashed = rows.filter((r) => r.entry.status?.setAside);
  const rest = rows.filter((r) => !telling.includes(r) && !elsewhere.includes(r) && !stashed.includes(r));
  const quiet = rest.length === rows.length;
  const most = Math.max(1, ...telling.map(weight));
  const columns = compact ? 'grid-cols-[8.5rem_minmax(0,1fr)_7.5rem]' : 'grid-cols-[11.5rem_minmax(0,1fr)_9rem]';
  const allCurrent = rest.every((r) => r.verdict?.kind === 'current');
  return (
    <div className="flex flex-col gap-2.5">
      {telling.map((r) => (
        <ChartRow key={r.project.path} row={r} most={most} columns={columns} {...fold(`pull ${r.project.path}`)} />
      ))}
      {elsewhere.length > 0 && <OtherBranches rows={elsewhere} apart={telling.length > 0} fold={(path) => fold(`switch ${path}`)} />}
      {stashed.length > 0 && <StashedEdits rows={stashed} apart={telling.length + elsewhere.length > 0} />}
      {rest.length > 0 && !quiet && (
        <button
          onClick={() => setShowRest((v) => !v)}
          aria-expanded={showRest}
          className="self-start text-xs text-ink-faint hover:text-ink focus:outline-none focus-visible:text-ink focus-visible:underline"
        >
          {showRest ? 'Hide' : 'Show'} the {rest.length === 1 ? 'one' : rest.length}{' '}
          {allCurrent ? `that ${rest.length === 1 ? 'is' : 'are'} up to date` : `other${rest.length === 1 ? '' : 's'}`}
        </button>
      )}
      {(showRest || quiet) && rest.length > 0 && (
        <div className="flex max-h-52 flex-col gap-1.5 overflow-y-auto">
          {rest.map(({ project, entry, verdict }) => (
            <div key={project.path} className="flex items-baseline gap-2 text-xs" title={project.path}>
              <span className="max-w-[50%] flex-shrink-0 truncate text-ink-muted">{project.name}</span>
              <span className="min-w-0 flex-1 truncate text-[11px] text-ink-faint">{entry.status?.branch}</span>
              <span className="flex-shrink-0 text-[11px] text-ink-faint">{verdict?.label ?? 'checking'}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/// Repos off their default branch. "Up to date" there only means with their
/// own branch, so main can be weeks ahead of what a chat here would read.
function OtherBranches({
  rows,
  apart,
  fold,
}: {
  rows: readonly RepoSyncRow[];
  apart: boolean;
  fold: (path: string) => Fold;
}) {
  const away = rows.filter((r) => r.away);
  const free = away.filter((r) => !r.away?.why && !r.entry.syncing);
  const targets = [...new Set(free.map((r) => r.away!.to))];
  const switching = rows.some((r) => r.entry.switching);
  return (
    <div className={'flex flex-col gap-1.5 ' + (apart ? 'mt-1 border-t border-card-strong pt-3' : '')}>
      <div className="flex min-h-[26px] items-center gap-3">
        <span className="min-w-0 flex-1 truncate text-[13px] text-ink">
          {away.length > 0 ? `${away.length} ${away.length === 1 ? 'repo is' : 'repos are'} on another branch` : 'Back on the default branch'}
        </span>
        {free.length > 0 && !switching && (
          <button
            onClick={() => void useRepoSyncStore.getState().switchToDefault(free.map((r) => r.project.path))}
            title="Their branches and commits stay as they are"
            className="flex-shrink-0 whitespace-nowrap rounded-full border border-card-strong px-3 py-1 text-xs text-ink hover:bg-card-strong"
          >
            Switch {free.length === 1 ? '' : `${free.length} `}to {targets.length > 2 ? 'default' : targets.join('/')}
          </button>
        )}
      </div>
      <div className={'flex flex-col gap-1.5 ' + (rows.some((r) => fold(r.project.path).open) ? '' : '-mx-1.5 max-h-40 overflow-y-auto px-1.5')}>
        {rows.map((row) => {
          const { project, entry, away: off } = row;
          const { open, onToggle, onLeave } = fold(project.path);
          const held = !!off?.why && !entry.syncing;
          const Line = held ? 'button' : 'div';
          const error = entry.switched?.error;
          const back = !!entry.switched && !error && !off;
          return (
            <div key={project.path} title={project.path}>
              <Line className={'flex w-full items-baseline gap-2 text-left text-xs ' + (held ? HELD_ROW : '')} {...(held ? { onClick: onToggle, 'aria-expanded': open } : {})}>
                <span className="max-w-[45%] flex-shrink-0 truncate text-ink-muted">{project.name}</span>
                <span className="min-w-0 flex-1 truncate text-[11px] text-ink-faint" title={entry.status?.branch}>
                  {back ? `was on ${entry.switched!.from}` : entry.status?.branch}
                </span>
                <span
                  className={
                    'flex-shrink-0 text-[11px] ' +
                    (error ? 'text-red-600 dark:text-red-300' : back ? 'text-green-600 dark:text-green-300' : off?.why ? 'text-amber-700 dark:text-amber-300' : 'text-ink-faint')
                  }
                >
                  {entry.switching ? 'Switching' : error ? "couldn't switch" : back ? `on ${entry.status?.branch}` : off?.why}
                  {held && <Chevron open={open} />}
                </span>
              </Line>
              {held && open && <RepoSyncFix row={row} goal="default" onLeave={onLeave} />}
              {error && (
                <div className="line-clamp-2 break-words text-[11px] text-ink-muted" title={error}>
                  {error}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

interface Fold {
  open: boolean;
  onToggle: () => void;
  onLeave?: () => void;
}

/// A yellow row is a question, so all of it is the way to the answer.
const HELD_ROW = '-mx-1.5 !w-[calc(100%+0.75rem)] rounded px-1.5 hover:bg-card focus:outline-none focus-visible:ring-1 focus-visible:ring-accent';

function ChartRow({ row, most, columns, open, onToggle, onLeave }: { row: RepoSyncRow; most: number; columns: string } & Fold) {
  const { project, entry, verdict, moved } = row;
  const n = weight(row);
  const why = verdict?.kind === 'skipped' ? verdict.why : undefined;
  const failed = entry.result?.ok === false ? entry.result.error : undefined;
  const trouble = failed ?? (entry.status?.fetchError ? `Couldn't fetch: ${entry.status.fetchError}` : undefined);
  const synced = moved > 0 && !entry.status?.behind;
  const [bar, ink] = failed
    ? ['bg-red-500', 'text-red-600 dark:text-red-300']
    : synced
      ? ['bg-green-500', 'text-green-600 dark:text-green-300']
      : why
        ? ['bg-amber-500', 'text-amber-700 dark:text-amber-300']
        : ['bg-accent', 'text-ink-muted'];
  const note = entry.syncing
    ? 'Syncing'
    : failed
      ? "couldn't sync"
      : synced
        ? `${moved} commit${moved === 1 ? '' : 's'} pulled`
        : n === 0
          ? "couldn't check"
          : why
            ? why
            : String(n);
  const held = !!why && !entry.syncing;
  const Line = held ? 'button' : 'div';
  return (
    <div title={[project.path, entry.status?.branch].filter(Boolean).join('\n')}>
      <Line
        className={'grid h-[22px] w-full items-center gap-x-4 text-left ' + columns + (held ? ` ${HELD_ROW}` : '')}
        {...(held ? { onClick: onToggle, 'aria-expanded': open } : {})}
      >
        <span className="truncate text-[13px] text-ink">{project.name}</span>
        <span className="block">
          {n > 0 && (
            <span
              className={'block h-1.5 min-w-[6px] rounded-full transition-[width,background-color] duration-500 ease-out motion-reduce:transition-none ' + bar + (entry.syncing ? ' animate-pulse' : '')}
              style={{ width: synced ? 6 : `${(n / most) * 100}%` }}
            />
          )}
        </span>
        <span className={'truncate text-right text-xs tabular-nums ' + ink}>
          {note}
          {held && <Chevron open={open} />}
        </span>
      </Line>
      {held && open && <RepoSyncFix row={row} goal="upstream" onLeave={onLeave} />}
      {trouble && (
        <div className="line-clamp-2 break-words text-[11px] text-ink-muted" title={trouble}>
          {trouble}
        </div>
      )}
    </div>
  );
}

export function RefreshIcon({ spinning }: { spinning: boolean }) {
  return (
    <svg viewBox="0 0 16 16" className={'h-3.5 w-3.5 ' + (spinning ? 'animate-spin' : '')} fill="none" aria-hidden>
      <path d="M13 8a5 5 0 1 1-1.5-3.6M13 2.5v2.6h-2.6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function sinceLabel(at: number): string {
  const label = agoLabel(at, Date.now());
  return /^\d/.test(label) ? `${label} ago` : 'just now';
}
