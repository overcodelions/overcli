// The controls laid over a terminal so each command and its output can be
// picked up as one thing: a stripe behind every other block, a `>_` beside each
// command that says how it went and selects the block, and copy buttons on the
// block under the pointer.
//
// A terminal starts every command after its prompt, so an entered command is
// covered and drawn again here: bolder, without the prompt, and always in the
// same place.
//
// Only positions are kept in state, and only replaced when they change, so a
// busy build repaints xterm's canvas without re-rendering this every frame.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Terminal } from '@xterm/xterm';
import { shortenPaths, type BlockPart, type BlockTracker } from '../terminalBlocks';
import type { TerminalAssistant } from '../terminalAssistant';
import { isMac } from '../platform';
import { useStore } from '../store';
import { TerminalAssist } from './TerminalAssist';
import { TerminalFind } from './TerminalFind';

interface Placed {
  id: number;
  top: number;
  height: number;
  /// How much of the top is the command rather than its output.
  commandHeight: number;
  /// Its first and its last row are on screen.
  startsHere: boolean;
  endsHere: boolean;
  /// The command's own rows, from `top`. Null when they are scrolled away.
  text: { top: number; height: number; row: number; left: number } | null;
  command: string;
  folder: string;
  /// Lines of output, when there are enough of them to be worth saying.
  lines: number | null;
  selected: boolean;
  hasOutput: boolean;
  running: boolean;
  failed: number | null;
}

/// Fewer lines than this can be seen at a glance.
const MANY_LINES = 20;

const PARTS: Array<{ part: BlockPart; label: string; title: string }> = [
  { part: 'command', label: 'Command', title: 'Copy the command' },
  { part: 'output', label: 'Output', title: 'Copy the output' },
  { part: 'both', label: 'Both', title: 'Copy the command and its output' },
];

export function TerminalBlocks({
  term,
  tracker,
  assistant,
}: {
  term: Terminal;
  tracker: BlockTracker;
  assistant: TerminalAssistant;
}) {
  const layer = useRef<HTMLDivElement>(null);
  const workspaces = useStore((s) => s.workspaces);
  const [placed, setPlaced] = useState<Placed[]>([]);
  /// The middle of the prompt waiting for a command, when it is on screen.
  const [waiting, setWaiting] = useState<number | null>(null);
  /// The block at the very start of the terminal, whose stripe fills the edge.
  const [atTop, setAtTop] = useState<number | null>(null);
  const [hovered, setHovered] = useState<number | null>(null);
  const [copied, setCopied] = useState<BlockPart | null>(null);
  /// The block whose command is pinned at the top while its output is read.
  const [pinned, setPinned] = useState<Layout['pinned']>(null);
  const [find, setFind] = useState<{ id: number; opened: number } | null>(null);

  useEffect(() => {
    let last = '';
    const place = () => {
      const next = layer.current ? layout(term, tracker, layer.current) : NOTHING;
      dropPrompt(term, next.waiting === null ? null : tracker.promptRow());
      const key = JSON.stringify(next);
      if (key === last) return;
      last = key;
      setPlaced(next.placed);
      setWaiting(next.waiting);
      setAtTop(next.atTop);
      setPinned(next.pinned);
    };
    // Parsing as well as drawing: a mark on its own draws nothing.
    const subs = [
      term.onRender(place),
      term.onWriteParsed(place),
      term.onScroll(place),
      term.onSelectionChange(place),
      term.buffer.onBufferChange(place),
    ];
    place();
    return () => {
      subs.forEach((s) => s.dispose());
      dropPrompt(term, null);
    };
  }, [term, tracker]);

  // Watched on the parent: the layer itself lets the pointer through, so
  // selecting text by hand works as it always has.
  const placedRef = useRef(placed);
  placedRef.current = placed;
  const topRef = useRef({ pinned, atTop });
  topRef.current = { pinned, atTop };
  useEffect(() => {
    const parent = layer.current?.parentElement;
    if (!parent) return;
    const move = (e: PointerEvent) => {
      // The buttons never leave from under the pointer, pressed or not: a click
      // that moves a pixel is still a click.
      if (e.target instanceof Element && e.target.closest('[data-terminal-block-actions]')) return;
      // Mid-drag, buttons appearing under the pointer would only be in the way.
      if (e.buttons !== 0) {
        setHovered(null);
        return;
      }
      const y = e.clientY - parent.getBoundingClientRect().top;
      setHovered(blockAt(y, placedRef.current, topRef.current));
    };
    const leave = () => setHovered(null);
    parent.addEventListener('pointermove', move);
    parent.addEventListener('pointerleave', leave);
    return () => {
      parent.removeEventListener('pointermove', move);
      parent.removeEventListener('pointerleave', leave);
    };
  }, []);

  const openFind = useCallback((id: number) => setFind((f) => ({ id, opened: (f?.opened ?? 0) + 1 })), []);
  const closeFind = useCallback(() => {
    setFind(null);
    term.focus();
  }, [term]);

  // ⌘F searches the block under the pointer, else the newest on screen. Ctrl+F
  // belongs to the shell, so elsewhere it is Ctrl+Shift+F.
  const hoveredRef = useRef(hovered);
  hoveredRef.current = hovered;
  useEffect(() => {
    const parent = layer.current?.parentElement;
    if (!parent) return;
    const down = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== 'f' || e.altKey) return;
      if (isMac() ? !e.metaKey || e.ctrlKey || e.shiftKey : !e.ctrlKey || !e.shiftKey || e.metaKey) return;
      const blocks = placedRef.current;
      const id = hoveredRef.current ?? blocks[blocks.length - 1]?.id;
      if (id === undefined) return;
      e.preventDefault();
      e.stopPropagation();
      openFind(id);
    };
    parent.addEventListener('keydown', down, true);
    return () => parent.removeEventListener('keydown', down, true);
  }, [openFind]);

  // The buttons here sit over the terminal and would swallow the wheel. Handed
  // on as the same event, so it scrolls just as it does everywhere else.
  useEffect(() => {
    const el = layer.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      term.element?.querySelector('.xterm-screen')?.dispatchEvent(new WheelEvent('wheel', e));
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, [term]);

  useEffect(() => setCopied(null), [hovered]);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), 1200);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = (id: number, part: BlockPart) => {
    tracker.select(id, part);
    term.focus();
    void navigator.clipboard.writeText(tracker.text(id, part)).then(
      () => setCopied(part),
      () => {},
    );
  };

  const current = placed.find((b) => b.id === hovered);
  const keys = isMac() ? '⌘↑ / ⌘↓' : 'Ctrl+Shift+↑ / ↓';

  const pinnedBlock = pinned && placed.find((b) => b.id === pinned.id);
  const findKey = isMac() ? '⌘F' : 'Ctrl+Shift+F';
  const folderName = (b: Placed) => workspaces.find((w) => b.folder && w.rootPath.endsWith(`/${b.folder}`))?.name ?? b.folder;
  const rowHeight = (term.element?.querySelector('.xterm-screen')?.getBoundingClientRect().height ?? 0) / term.rows;

  return (
    <>
      <div ref={layer} data-terminal-blocks className="pointer-events-none absolute inset-0 z-10 overflow-hidden">
        {placed.map((b) => (
          <div key={b.id} className="absolute inset-x-0" style={{ top: b.top, height: b.height }}>
            {/* Hides the terminal's own copy of the command, and takes the
                output back a little so the command stands out. */}
            <div aria-hidden className="absolute inset-x-0 top-0 bg-surface" style={{ height: b.commandHeight }} />
            <div aria-hidden className="absolute inset-x-0 bottom-0 bg-surface/25" style={{ top: b.commandHeight }} />
            {/* Over those, or they would show through it as patches. */}
            <div
              aria-hidden
              className={'absolute inset-x-0 ' + stripe(b, b.id === hovered)}
              // Scrolled partly away, it runs off the edge instead of ending there.
              style={{ top: b.startsHere && b.id !== atTop ? 0 : -60, bottom: b.endsHere ? 0 : -60 }}
            />
            {b.text && (
              <div
                className={'absolute right-0 flex items-center gap-6 pr-5 ' + (b.selected ? 'bg-accent/25' : '')}
                style={{ top: b.text.top, height: b.text.height, left: b.text.left, alignItems: 'safe center' }}
              >
                <span
                  data-terminal-command
                  className={
                    'min-w-0 flex-1 font-semibold text-ink ' +
                    (b.text.height > b.text.row * 1.5 ? 'whitespace-pre-wrap [overflow-wrap:anywhere]' : 'truncate whitespace-pre')
                  }
                  style={{ fontFamily: term.options.fontFamily, fontSize: term.options.fontSize, lineHeight: `${b.text.row}px` }}
                >
                  {b.command}
                </span>
                <Note block={b} folder={folderName(b)} hidden={b.id === hovered} />
              </div>
            )}
            <button
              tabIndex={-1}
              className="pointer-events-auto absolute bottom-0 left-0 top-0 w-8 cursor-pointer"
              title={`Select this command and its output (${keys})`}
              aria-label="Select this command and its output"
              onClick={() => {
                tracker.select(b.id, 'both');
                term.focus();
              }}
            >
              {b.text && (
                <PromptMark
                  middle={middleOf(b.text)}
                  colour={markColour(b)}
                />
              )}
            </button>
          </div>
        ))}
        {pinned && pinnedBlock && (
          <button
            type="button"
            tabIndex={-1}
            data-terminal-pinned
            className="pointer-events-auto absolute inset-x-0 flex cursor-pointer items-center gap-6 border-b border-card bg-surface-elevated pl-8 pr-5 text-left"
            style={{ top: pinned.top, height: pinned.height }}
            title="Go to the start of this command"
            onClick={() => {
              term.scrollToLine(Math.max(0, (tracker.rows().find((r) => r.block.id === pinned.id)?.start ?? 0) - 1));
              term.focus();
            }}
          >
            <PromptMark middle={pinned.height / 2} colour={markColour(pinnedBlock)} />
            <span
              className="min-w-0 flex-1 truncate font-semibold text-ink"
              style={{ fontFamily: term.options.fontFamily, fontSize: term.options.fontSize }}
            >
              {pinnedBlock.command}
            </span>
            <Note block={pinnedBlock} folder={folderName(pinnedBlock)} hidden={pinned.id === hovered} />
          </button>
        )}
        {waiting !== null && <PromptMark middle={waiting} colour="text-ink-faint" />}
        {current && (
          <div
            data-terminal-block-actions
            role="toolbar"
            aria-label="Copy from this block"
            className="pointer-events-auto absolute right-4 flex h-6 items-center gap-px rounded-md border border-card-strong bg-surface-elevated p-px text-[11px] shadow-md"
            style={{
              top:
                current.id === pinned?.id
                  ? pinned.top + pinned.height / 2 - 12
                  : Math.max(2, current.top + (current.text ? middleOf(current.text) - 12 : 4)),
            }}
          >
            <svg className="ml-1.5 mr-0.5 text-ink-faint" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden>
              <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
              <path d="M10.5 5.5V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5" />
            </svg>
            {PARTS.map(({ part, label, title }) => (
              <button
                key={part}
                tabIndex={-1}
                className={
                  'relative h-full rounded px-1.5 hover:bg-ink/10 ' +
                  (copied === part ? 'text-accent' : 'text-ink-muted hover:text-ink')
                }
                title={title}
                aria-label={title}
                onClick={() => copy(current.id, part)}
              >
                {/* Keeps the button its own width while it says it worked. */}
                <span className={copied === part ? 'invisible' : ''}>{label}</span>
                {copied === part && (
                  <svg className="absolute inset-0 m-auto" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                    <path d="m3.5 8.5 3 3 6-7" />
                  </svg>
                )}
              </button>
            ))}
            {current.hasOutput && (
              <button
                tabIndex={-1}
                className="h-full rounded px-1.5 text-ink-muted hover:bg-ink/10 hover:text-ink"
                title={`Search this output (${findKey})`}
                aria-label="Search this output"
                onClick={() => openFind(current.id)}
              >
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden>
                  <circle cx="7" cy="7" r="4.5" />
                  <path d="m10.5 10.5 3 3" />
                </svg>
              </button>
            )}
            {fixable(current) && (
              <button
                tabIndex={-1}
                className="ml-0.5 h-full rounded bg-red-500/15 px-2 font-medium text-red-500 hover:bg-red-500/25"
                title="Ask a fast model for a fix. Sends this command and its output. Nothing runs until you press Enter."
                onClick={() => {
                  assistant.fix(current.id);
                  term.focus();
                }}
              >
                Fix
              </button>
            )}
            <span className="sr-only" role="status">{copied ? 'Copied' : ''}</span>
          </div>
        )}
      </div>
      {find && (
        <TerminalFind
          key={find.id}
          term={term}
          tracker={tracker}
          id={find.id}
          opened={find.opened}
          top={(pinned ? pinned.top + pinned.height : 0) + 6}
          onClose={closeFind}
        />
      )}
      <TerminalAssist
        term={term}
        assistant={assistant}
        promptTop={waiting === null ? null : waiting - rowHeight / 2}
        drop={dropOf(rowHeight)}
      />
    </>
  );
}

/// What the right-hand end of a command's line says about it. Hidden rather
/// than removed under the pointer, to keep the command clear of the toolbar.
function Note({ block: b, folder, hidden }: { block: Placed; folder: string; hidden: boolean }) {
  const status = b.failed !== null ? `Exit ${b.failed}` : b.running ? 'Running' : '';
  const about = [b.lines !== null ? `${b.lines.toLocaleString()} lines` : '', folder].filter(Boolean).join(' · ');
  return (
    <span className={'max-w-[45%] shrink-0 truncate text-xs text-ink-muted ' + (hidden ? 'invisible min-w-[250px]' : '')}>
      {about}
      {about && status && ' · '}
      <span className={b.running ? 'text-emerald-500' : 'text-red-500'}>{status}</span>
      {/* Where the toolbar's button will be under the pointer. */}
      {fixable(b) && <span className="ml-2 rounded bg-red-500/15 px-2 py-0.5 text-[11px] font-medium text-red-500">Fix</span>}
    </span>
  );
}

function markColour(b: Placed): string {
  return b.failed !== null ? 'text-red-500' : b.running ? 'text-emerald-500' : 'text-accent';
}

/// Stopping a command with Ctrl+C isn't it going wrong.
function fixable(b: Placed): boolean {
  return b.failed !== null && b.failed !== 130;
}

/// The `>_` in front of a command, in the colour of how it went.
function PromptMark({ middle, colour }: { middle: number; colour: string }) {
  return (
    <svg
      className={'absolute left-2.5 -translate-y-1/2 ' + colour}
      style={{ top: middle }}
      width="15"
      height="12"
      viewBox="0 0 15 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="m1.5 2 4 4-4 4M8 10h5.5" />
    </svg>
  );
}

/// Every other block is tinted, by id so that a stripe keeps its colour as
/// older blocks leave the scrollback.
function stripe(b: Placed, hovered: boolean): string {
  if (hovered) return 'bg-ink/[0.055]';
  return b.id % 2 === 1 ? 'bg-ink/[0.025]' : '';
}

/// The middle of a command's first line, which is centred in its rows when it
/// needs fewer of them drawn here than it did typed.
function middleOf(text: { top: number; height: number }): number {
  return Math.round(text.top + text.height / 2);
}

/// How far below its own row a command is drawn, which shares the blank lines
/// above and below it out as the space on each side.
function dropOf(rowHeight: number): number {
  return Math.round(rowHeight * 0.4);
}

/// Moves the prompt being typed at down as far as its command will be drawn, so
/// that it stays put on Enter. xterm reuses its row elements, so every other
/// row is put back.
function dropPrompt(term: Terminal, promptRow: number | null): void {
  const rows = term.element?.querySelector('.xterm-rows')?.children;
  const box = term.element?.querySelector('.xterm-screen')?.getBoundingClientRect();
  if (!rows || !box) return;
  const from = promptRow === null ? Infinity : promptRow - term.buffer.active.viewportY;
  const moved = `translateY(${dropOf(box.height / term.rows)}px)`;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] as HTMLElement;
    const transform = i >= from ? moved : '';
    if (row.style.transform !== transform) row.style.transform = transform;
  }
}

function isBlank(term: Terminal, row: number): boolean {
  return !term.buffer.active.getLine(row)?.translateToString(true).trim();
}

function allBlank(term: Terminal, from: number, to: number): boolean {
  for (let row = from; row < to; row++) if (!isBlank(term, row)) return false;
  return true;
}

/// The block at `y`, in px from the top of the layer. The first one reaches the
/// edge above it when its stripe or its pinned command does.
export function blockAt(
  y: number,
  placed: Array<{ id: number; top: number; height: number }>,
  { pinned, atTop }: Pick<Layout, 'pinned' | 'atTop'>,
): number | null {
  if (pinned && y < pinned.top + pinned.height) return pinned.id;
  return placed.find((b) => (y >= b.top || b.id === atTop) && y < b.top + b.height)?.id ?? null;
}

interface Layout {
  placed: Placed[];
  waiting: number | null;
  atTop: number | null;
  pinned: { id: number; top: number; height: number } | null;
}

const NOTHING: Layout = { placed: [], waiting: null, atTop: null, pinned: null };

/// The blocks on screen, in px from the top of the layer.
function layout(term: Terminal, tracker: BlockTracker, layer: HTMLElement): Layout {
  // A full-screen program has the whole terminal; the blocks are behind it.
  if (term.buffer.active.type === 'alternate') return NOTHING;
  const screen = term.element?.querySelector('.xterm-screen');
  if (!screen) return NOTHING;
  const box = screen.getBoundingClientRect();
  if (box.height === 0) return NOTHING;
  const rowHeight = box.height / term.rows;
  const row = Math.round(rowHeight);
  const origin = box.top - layer.getBoundingClientRect().top;
  const left = box.left - layer.getBoundingClientRect().left;
  const first = term.buffer.active.viewportY;
  const cursor = term.buffer.active.baseY + term.buffer.active.cursorY;
  const selection = term.getSelectionPosition();
  const drop = dropOf(rowHeight);
  // Where the blank line between two blocks is split, so that they meet.
  const under = Math.round(rowHeight * 0.7);
  const over = row - under;
  // A command with no blank line under it needs more of the one above: bash
  // gives no warning of `( … )`, and a shell from an older version has none.
  const overTight = row - Math.round(rowHeight * 0.4);
  const placed: Placed[] = [];
  let atTop: number | null = null;
  let previousEnd = 0;
  for (const { block, start, commandEnd, output, end } of tracker.rows()) {
    const from = Math.max(start, first);
    const to = Math.min(end, first + term.rows);
    if (to <= from) continue;
    if (start === 0 && first === 0) atTop = block.id;
    const startsHere = start >= first;
    // While it runs the cursor's line is part of it, and a block that has
    // reached the last line fills the edge below too.
    const cursorRow = block.running && end === cursor ? 1 : 0;
    const endsHere = end + cursorRow < first + term.rows || (!block.running && end === first + term.rows);
    const roomAbove = start === 0 || isBlank(term, start - 1);
    const above = startsHere && roomAbove ? (commandEnd < output ? over : overTight) : 0;
    const below = (cursorRow && end < first + term.rows ? row : 0) + (endsHere && isBlank(term, end) ? under : 0);
    const top = Math.round(origin + (from - first) * rowHeight) - above;
    // Rounding, or a second blank line, would leave a gap between stripes.
    const previous = placed[placed.length - 1];
    if (previous && allBlank(term, previousEnd, start)) previous.height = top - previous.top;
    previousEnd = end;
    const height = Math.round((to - from) * rowHeight) + above + below;
    const textHeight = Math.round((commandEnd - start) * rowHeight);
    const moved = commandEnd < output ? drop : roomAbove ? -Math.round(rowHeight * 0.2) : 0;
    // With no output, the middle of the block.
    const quiet = output >= end && !block.running && startsHere && endsHere;
    const many = tracker.lineCount(block.id);
    placed.push({
      id: block.id,
      top,
      height,
      commandHeight: output > from ? Math.round((Math.min(output, to) - from) * rowHeight) + above + (output >= end && !block.running ? below : 0) : 0,
      startsHere,
      endsHere,
      text:
        commandEnd > from
          ? {
              top: quiet ? Math.round((height - textHeight) / 2) : above + Math.round((start - from) * rowHeight) + moved,
              height: textHeight,
              row,
              left,
            }
          : null,
      command: shortenPaths(block.command),
      folder: block.folder,
      lines: many !== null && many >= MANY_LINES ? many : null,
      hasOutput: end > output,
      selected: !!selection && selection.start.y < commandEnd && selection.end.y >= start && !(selection.end.y === start && selection.end.x === 0),
      running: block.running,
      failed: block.exitCode ? block.exitCode : null,
    });
  }
  const at = tracker.promptRow();
  const visible = at !== null && at >= first && at < first + term.rows;
  // Exactly over the first row, so it never cuts a line of output in half. The
  // end of the block pushes it off the top.
  const top = placed[0];
  const height = Math.round(origin + rowHeight);
  const pinned =
    top && !top.startsHere
      ? { id: top.id, top: top.endsHere ? Math.min(0, top.top + top.height - height) : 0, height }
      : null;
  return { placed, atTop, pinned, waiting: visible ? Math.round(origin + (at - first + 0.5) * rowHeight) + drop : null };
}
