// What to do about a repo that can't move: opened from its yellow row. It
// shows the edits in the way and offers only the ways out that would work.

import { useEffect, useState } from 'react';
import type { RepoEdit } from '@shared/types';
import { useStore } from '../store';
import { useRepoSyncStore } from '../repoSyncStore';
import { askAbout } from '../repoSync';
import type { RepoSyncRow } from './RepoSyncRows';

const QUIET = 'whitespace-nowrap rounded-full border border-card-strong px-3 py-1 text-xs text-ink hover:bg-card-strong disabled:opacity-40';
const MAIN = 'whitespace-nowrap rounded-full bg-accent px-3 py-1 text-xs font-semibold text-white hover:opacity-90 dark:text-[#14141a]';

/// Rows drawn; a mass reformat can touch thousands of files.
const ROWS = 200;

export function RepoSyncFix({
  row,
  goal,
  onLeave,
}: {
  row: RepoSyncRow;
  /// The move being held up: catching up, or going to the default branch.
  goal: 'upstream' | 'default';
  onLeave?: () => void;
}) {
  const { project, entry } = row;
  const status = entry.status!;
  const why = (goal === 'default' ? row.away?.why : row.verdict?.kind === 'skipped' ? row.verdict.why : '') ?? '';
  const inUse = why === 'agent running';
  const [edits, setEdits] = useState<RepoEdit[] | null>(null);
  const [shown, setShown] = useState('');
  const { pullKeepingEdits, stashAndMove } = useRepoSyncStore.getState();

  useEffect(() => {
    let gone = false;
    if (status.changed === 0) return setEdits([]);
    void window.overcli
      .invoke('git:repoEdits', { cwd: project.path })
      .catch(() => [])
      .then((found) => !gone && setEdits(found));
    return () => {
      gone = true;
    };
  }, [project.path, status]);

  const ask = () => {
    const s = useStore.getState();
    const draft = s.conversationDrafts['__welcome__']?.trim();
    const text = askAbout(project.name, status);
    // Seeded, not sent, and never over something half written.
    s.setDraft('__welcome__', draft ? `${draft}\n\n${text}` : text);
    s.startNewConversation(project.id);
    onLeave?.();
  };

  const diverged = goal === 'upstream' && status.ahead > 0;
  const clash = goal === 'upstream' ? (edits ?? []).filter((e) => e.incoming) : [];
  const clashing = new Set(clash);
  const commits = `${status.behind} incoming commit${status.behind === 1 ? '' : 's'}`;
  const says = inUse
    ? 'An agent is working in this repo. It can move once that finishes.'
    : diverged
      ? `${status.ahead} commit${status.ahead === 1 ? '' : 's'} here ${status.ahead === 1 ? "isn't" : "aren't"} on ${status.upstream}, so the ${commits} need a merge or a rebase.`
      : goal === 'default'
        ? `Stashing keeps these edits so ${status.branch} can be left. You can put them back from here.`
        : edits === null
          ? ''
          : clash.length > 0
            ? `The ${commits} also change${status.behind === 1 ? 's' : ''} ${clash.length === 1 ? clash[0].path.split('/').pop() : `${clash.length} of these files`}, so the edits have to be stashed first. You can put them back after.`
            : `The ${commits} ${status.behind === 1 ? "doesn't" : "don't"} touch ${status.changed === 1 ? 'this file' : 'these files'}, so you can pull and keep your edits.`;

  return (
    <div className="mb-1.5 mt-1.5 flex flex-col gap-2.5 rounded-lg border border-card-strong bg-card px-3 py-2.5 text-xs">
      {!!edits?.length && (
        <div className="flex max-h-64 flex-col gap-1 overflow-y-auto">
          {edits.slice(0, ROWS).map((e) => (
            <EditRow
              key={e.path}
              repo={project.path}
              edit={e}
              locked={inUse}
              clashes={clashing.has(e)}
              open={shown === e.path}
              onToggle={() => setShown(shown === e.path ? '' : e.path)}
            />
          ))}
          {edits.length > ROWS && <div className="flex-shrink-0 text-ink-faint">and {edits.length - ROWS} more</div>}
        </div>
      )}
      {says && <div className="leading-relaxed text-ink-muted">{says}</div>}
      {entry.editError && <div className="break-words text-red-600 dark:text-red-300">{entry.editError}</div>}
      {!inUse && (
        <div className="flex flex-wrap gap-2">
          {goal === 'upstream' && !diverged && edits && clash.length === 0 && (
            <button className={MAIN} onClick={() => void pullKeepingEdits(project.path)}>
              Pull, keep edits
            </button>
          )}
          {status.changed > 0 && !diverged && (
            <button className={goal === 'default' || clash.length > 0 ? MAIN : QUIET} onClick={() => void stashAndMove(project.path, goal)}>
              {goal === 'default' ? `Stash and switch to ${status.defaultBranch}` : 'Stash and pull'}
            </button>
          )}
          <button className={QUIET} onClick={ask} title="Starts a chat in this repo with the question filled in">
            Ask in a chat
          </button>
        </div>
      )}
    </div>
  );
}

function EditRow({
  repo,
  edit,
  locked,
  clashes,
  open,
  onToggle,
}: {
  repo: string;
  edit: RepoEdit;
  locked: boolean;
  clashes: boolean;
  open: boolean;
  onToggle: () => void;
}) {
  const [diff, setDiff] = useState<string | null>(null);
  const [sure, setSure] = useState(false);
  useEffect(() => {
    setSure(false);
    if (!open) return;
    let gone = false;
    void window.overcli
      .invoke('git:repoEditDiff', { cwd: repo, path: edit.path })
      .catch(() => '')
      .then((text) => !gone && setDiff(text));
    return () => {
      gone = true;
    };
  }, [open, repo, edit]);
  const cut = edit.path.lastIndexOf('/') + 1;
  return (
    <div className="flex-shrink-0">
      <button
        onClick={onToggle}
        aria-expanded={open}
        title={edit.path}
        className="flex w-full items-baseline gap-2 rounded text-left hover:text-ink focus:outline-none focus-visible:ring-1 focus-visible:ring-accent"
      >
        <span className="flex min-w-0 flex-1">
          <span className="flex-shrink-0 text-ink">{edit.path.slice(cut)}</span>
          {cut > 0 && <span className="ml-2 truncate text-ink-faint">{edit.path.slice(0, cut - 1)}</span>}
        </span>
        {clashes && <span className="flex-shrink-0 text-amber-700 dark:text-amber-300">incoming too</span>}
        <span className="flex-shrink-0 tabular-nums">
          {edit.additions === null ? (
            <span className="text-ink-faint">binary</span>
          ) : (
            <>
              <span className="text-green-600 dark:text-green-300">+{edit.additions}</span>{' '}
              <span className="text-red-600 dark:text-red-300">-{edit.deletions}</span>
            </>
          )}
          <Chevron open={open} />
        </span>
      </button>
      {open && diff !== null && (
        <div className="mb-1.5 mt-1.5">
          <pre className="max-h-40 overflow-auto rounded bg-surface py-1.5 font-mono text-[11px] leading-[1.5]">
            {(diff || 'Nothing to show.').split('\n').map((line, i) => (
              <div key={i} className={'w-max min-w-full px-2 ' + lineTone(line)}>
                {line || ' '}
              </div>
            ))}
          </pre>
          {/* A new file has no earlier version, so discarding would delete it. */}
          {!edit.added && !locked && (
            <div className="mt-1.5 flex items-center gap-3">
              {sure ? (
                <>
                  <span className="text-ink-muted">This can't be undone.</span>
                  <button className="text-red-600 hover:underline dark:text-red-300" onClick={() => void useRepoSyncStore.getState().discardEdit(repo, edit.path)}>
                    Discard edit
                  </button>
                  <button className="text-ink-muted hover:text-ink" onClick={() => setSure(false)}>
                    Keep it
                  </button>
                </>
              ) : (
                <button className="text-ink-faint hover:text-ink" onClick={() => setSure(true)}>
                  Discard edit…
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function lineTone(line: string): string {
  if (line.startsWith('+')) return 'bg-green-500/10 text-green-700 dark:text-green-300';
  if (line.startsWith('-')) return 'bg-red-500/10 text-red-700 dark:text-red-300';
  return line.startsWith('@@') ? 'text-ink-faint' : 'text-ink-muted';
}

/// Edits a sync stashed, until they are put back or popped by hand.
export function StashedEdits({ rows, apart }: { rows: readonly RepoSyncRow[]; apart: boolean }) {
  return (
    <div className={'flex flex-col gap-1.5 ' + (apart ? 'mt-1 border-t border-card-strong pt-3' : '')}>
      <span className="text-[13px] text-ink">Stashed edits</span>
      {rows.map(({ project, entry, verdict, away }) => {
        const status = entry.status!;
        const { branch } = status.setAside!;
        const inUse = [away?.why, verdict?.kind === 'skipped' ? verdict.why : ''].includes('agent running');
        const wait = inUse ? 'agent running' : status.changed > 0 ? 'has newer edits' : '';
        return (
          <div key={project.path} title={project.path}>
            <div className="flex items-center gap-2 text-xs">
              <span className="max-w-[45%] flex-shrink-0 truncate text-ink-muted">{project.name}</span>
              <span className="min-w-0 flex-1 truncate text-[11px] text-ink-faint">from {branch}</span>
              {wait ? (
                <span className="flex-shrink-0 text-[11px] text-ink-faint">{wait}</span>
              ) : (
                <button
                  className={QUIET}
                  disabled={entry.syncing}
                  title={status.branch === branch ? 'Apply them to the files again' : `Switches back to ${branch} and applies them`}
                  onClick={() => void useRepoSyncStore.getState().putBackEdits(project.path)}
                >
                  Put back{status.branch === branch ? '' : ` on ${branch.length > 18 ? 'its branch' : branch}`}
                </button>
              )}
            </div>
            {entry.editError && !status.changed && <div className="break-words text-[11px] text-red-600 dark:text-red-300">{entry.editError}</div>}
          </div>
        );
      })}
    </div>
  );
}

export function Chevron({ open }: { open: boolean }) {
  return (
    <svg viewBox="0 0 16 16" className={'ml-1 inline-block h-3 w-3 align-[-2px] transition-transform motion-reduce:transition-none ' + (open ? 'rotate-90' : '')} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M6 4l4 4-4 4" />
    </svg>
  );
}
