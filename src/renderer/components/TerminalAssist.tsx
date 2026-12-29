// Draws what the terminal's assistant has to offer: the rest of a command in
// gray after the cursor, and a card by the prompt while a model is asked for
// one. See terminalAssistant.ts for the deciding.

import { useSyncExternalStore } from 'react';
import type { Terminal } from '@xterm/xterm';
import type { AssistCard, TerminalAssistant } from '../terminalAssistant';

/// `promptTop` is where the waiting prompt is drawn, in px from the top of the
/// terminal, when it is on screen.
export function TerminalAssist({
  term,
  assistant,
  promptTop,
  drop,
}: {
  term: Terminal;
  assistant: TerminalAssistant;
  promptTop: number | null;
  drop: number;
}) {
  const { ghost, card } = useSyncExternalStore(assistant.subscribe, assistant.getState);
  return (
    <div className="pointer-events-none absolute inset-0 z-20 overflow-hidden">
      {ghost && <Ghost term={term} text={ghost} drop={promptTop === null ? 0 : drop} />}
      {card && (
        <Card
          card={card}
          promptTop={promptTop}
          onUse={() => {
            assistant.use();
            term.focus();
          }}
          onClose={() => {
            assistant.dismiss();
            term.focus();
          }}
        />
      )}
    </div>
  );
}

function Ghost({ term, text, drop }: { term: Terminal; text: string; drop: number }) {
  const screen = term.element?.querySelector('.xterm-screen')?.getBoundingClientRect();
  const layer = term.element?.parentElement?.parentElement?.getBoundingClientRect();
  if (!screen || !layer) return null;
  const row = screen.height / term.rows;
  const cell = screen.width / term.cols;
  const { cursorX, cursorY } = term.buffer.active;
  const left = screen.left - layer.left + cursorX * cell;
  return (
    <span
      data-terminal-ghost
      aria-hidden
      className="absolute overflow-hidden text-ellipsis whitespace-pre text-ink-faint"
      style={{
        left,
        top: screen.top - layer.top + cursorY * row + drop,
        maxWidth: Math.max(0, screen.right - layer.left - left),
        fontFamily: term.options.fontFamily,
        fontSize: term.options.fontSize,
        lineHeight: `${row}px`,
      }}
    >
      {text}
    </span>
  );
}

function Card({
  card,
  promptTop,
  onUse,
  onClose,
}: {
  card: AssistCard;
  promptTop: number | null;
  onUse: () => void;
  onClose: () => void;
}) {
  const heading =
    card.state === 'thinking'
      ? card.kind === 'fix'
        ? 'Looking for a fix…'
        : 'Finding a command…'
      : card.state === 'failed'
        ? "Couldn't get an answer"
        : card.placed
          ? 'Check it, then press Enter to run'
          : card.command
            ? 'Suggested command'
            : 'No command for this';
  // Just above the prompt, or below it when there is no room.
  const at =
    promptTop === null ? { bottom: 12 } : promptTop < 110 ? { top: promptTop + 32 } : { bottom: `calc(100% - ${promptTop - 8}px)` };
  return (
    <div
      data-terminal-assist
      role="status"
      className="pointer-events-auto absolute right-4 w-[380px] max-w-[calc(100%-3rem)] rounded-lg border border-card-strong bg-surface-elevated px-3 py-2 text-xs shadow-md"
      style={at}
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className={'font-medium ' + (card.state === 'failed' ? 'text-red-500' : 'text-ink')}>{heading}</div>
          <div className="mt-0.5 text-ink-muted [overflow-wrap:anywhere]">
            {card.state === 'thinking' ? <span className="line-clamp-1 font-mono">{card.subject}</span> : card.message}
          </div>
          {card.command && !card.placed && (
            <div className="mt-1.5 flex items-center gap-2">
              <code className="min-w-0 flex-1 text-ink [overflow-wrap:anywhere]">{card.command}</code>
              <button
                type="button"
                className="shrink-0 rounded-md bg-accent/15 px-2 py-1 font-medium text-accent hover:bg-accent/25"
                title="Put it at the prompt, in place of what's there. It won't run until you press Enter."
                onClick={onUse}
              >
                Put at prompt
              </button>
            </div>
          )}
        </div>
        <button
          type="button"
          className="-mr-1 shrink-0 rounded px-1 text-ink-faint hover:bg-ink/10 hover:text-ink"
          aria-label={card.state === 'thinking' ? 'Cancel' : 'Dismiss'}
          title={card.state === 'thinking' ? 'Cancel' : 'Dismiss'}
          onClick={onClose}
        >
          ×
        </button>
      </div>
    </div>
  );
}
