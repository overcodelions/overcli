// Search within one command's output: a box in the corner, every match marked,
// and the terminal scrolled to the one you are on.

import { useEffect, useMemo, useRef, useState } from 'react';
import type { Terminal } from '@xterm/xterm';
import { FIND_LIMIT, shortenPaths, type BlockTracker } from '../terminalBlocks';

/// How long output has to settle before a running command is searched again.
const SETTLE_MS = 150;

export function TerminalFind({
  term,
  tracker,
  id,
  opened,
  top,
  onClose,
}: {
  term: Terminal;
  tracker: BlockTracker;
  id: number;
  /// Goes up each time find is asked for, to take the focus back.
  opened: number;
  top: number;
  onClose: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [at, setAt] = useState(0);
  /// Bumped when the buffer changed, so rows found earlier may have moved.
  const [printed, setPrinted] = useState(0);
  const [viewportY, setViewportY] = useState(term.buffer.active.viewportY);

  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [opened, id]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const changed = () => {
      timer ??= setTimeout(() => {
        timer = null;
        setPrinted((n) => n + 1);
      }, SETTLE_MS);
    };
    const subs = [
      term.onWriteParsed(changed),
      term.onResize(changed),
      term.onRender(() => setViewportY(term.buffer.active.viewportY)),
      term.onScroll(() => setViewportY(term.buffer.active.viewportY)),
    ];
    return () => {
      if (timer) clearTimeout(timer);
      subs.forEach((s) => s.dispose());
    };
  }, [term]);

  const block = tracker.block(id);
  const gone = !block;
  useEffect(() => {
    if (gone) onClose();
  }, [gone, onClose]);

  // eslint-disable-next-line react-hooks/exhaustive-deps -- `printed` stands for the buffer's contents
  const matches = useMemo(() => tracker.find(id, query), [tracker, id, query, printed]);
  const current = matches.length === 0 ? -1 : Math.min(at, matches.length - 1);

  const show = (index: number, found = matches) => {
    const row = found[index]?.[0]?.row;
    setAt(index);
    if (row === undefined) return;
    const { viewportY: first } = term.buffer.active;
    // The top row is under the pinned command.
    if (row <= first || row >= first + term.rows) term.scrollToLine(Math.max(0, row - Math.floor(term.rows / 3)));
  };

  const search = (next: string) => {
    setQuery(next);
    const found = tracker.find(id, next);
    // From where you are reading, not back at the start.
    const ahead = found.findIndex((m) => m[0]!.row > term.buffer.active.viewportY);
    show(Math.max(0, ahead), found);
  };

  const step = (by: 1 | -1) => {
    if (matches.length > 0) show((current + by + matches.length) % matches.length);
  };

  const screen = term.element?.querySelector('.xterm-screen')?.getBoundingClientRect();
  const layer = term.element?.parentElement?.parentElement?.getBoundingClientRect();
  if (!block || !screen || !layer || term.buffer.active.type === 'alternate') return null;
  const rowHeight = screen.height / term.rows;
  const cell = screen.width / term.cols;
  const button = 'flex h-6 w-6 items-center justify-center rounded text-ink-muted hover:bg-ink/10 hover:text-ink disabled:opacity-40';

  return (
    <>
      <div aria-hidden className="pointer-events-none absolute inset-0 z-[11] overflow-hidden">
        {matches.map((parts, i) =>
          parts.map((p) =>
            p.row < viewportY || p.row >= viewportY + term.rows ? null : (
              <span
                key={`${p.row}:${p.column}`}
                data-terminal-match={i === current ? 'current' : 'other'}
                className={'absolute rounded-[2px] ' + (i === current ? 'bg-amber-400/50 ring-1 ring-amber-400' : 'bg-amber-400/25')}
                style={{
                  left: screen.left - layer.left + p.column * cell,
                  top: screen.top - layer.top + (p.row - viewportY) * rowHeight,
                  width: p.cells * cell,
                  height: rowHeight,
                }}
              />
            ),
          ),
        )}
      </div>
      <div
        data-terminal-find
        role="search"
        className="absolute right-4 z-30 flex w-[340px] max-w-[calc(100%-3rem)] items-center gap-0.5 rounded-lg border border-card-strong bg-surface-elevated py-1 pl-2.5 pr-1 text-xs shadow-md"
        style={{ top }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') onClose();
          else if (e.key === 'Enter' && e.target === input.current) step(e.shiftKey ? -1 : 1);
          else return;
          e.preventDefault();
        }}
      >
        <input
          ref={input}
          value={query}
          onChange={(e) => search(e.target.value)}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          aria-label="Search this command's output"
          placeholder={`Search in ${shortenPaths(block.command)}`}
          className="min-w-0 flex-1 text-ellipsis bg-transparent text-ink outline-none placeholder:text-ink-faint"
        />
        <span role="status" className="shrink-0 px-1.5 tabular-nums text-ink-muted">
          {query === '' ? '' : matches.length === 0 ? 'No matches' : `${current + 1} of ${matches.length}${matches.length === FIND_LIMIT ? '+' : ''}`}
        </span>
        <button type="button" className={button} disabled={matches.length === 0} aria-label="Previous match" title="Previous match (Shift+Enter)" onClick={() => step(-1)}>
          <Chevron d="m4 10 4-4 4 4" />
        </button>
        <button type="button" className={button} disabled={matches.length === 0} aria-label="Next match" title="Next match (Enter)" onClick={() => step(1)}>
          <Chevron d="m4 6 4 4 4-4" />
        </button>
        <button type="button" className={button} aria-label="Close search" title="Close (Esc)" onClick={onClose}>
          <Chevron d="m4.5 4.5 7 7m0-7-7 7" />
        </button>
      </div>
    </>
  );
}

function Chevron({ d }: { d: string }) {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={d} />
    </svg>
  );
}
