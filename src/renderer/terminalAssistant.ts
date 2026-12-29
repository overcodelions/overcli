// Help at the terminal's prompt: the rest of a command you have run before, a
// command from a description (`# what's using port 3000`), and a fix for one
// that failed.
//
// The shell owns the line being typed, so it is read off the screen and
// changed only by sending the keys a person would press. Nothing here ever
// presses Enter.

import type { IDisposable, Terminal } from '@xterm/xterm';
import type { TerminalAssistAnswer, TerminalAssistRequest } from '@shared/types';
import type { BlockTracker } from './terminalBlocks';
import type { CommandMemory } from './terminalSuggest';

/// Ctrl+E then Ctrl+U: to the end of the line, and clear back to its start.
const CLEAR_LINE = '\x05\x15';
/// Long enough for the shell to have drawn the keys typed just before Enter.
const ECHO_MS = 60;

export interface AssistCard {
  kind: 'fix' | 'describe';
  /// What it is about: the failed command, or what was asked for.
  subject: string;
  state: 'thinking' | 'done' | 'failed';
  message: string;
  command: string | null;
  /// It is already at the prompt.
  placed: boolean;
}

export interface AssistState {
  /// The rest of the suggested command, drawn from the cursor on.
  ghost: string | null;
  card: AssistCard | null;
}

export interface AssistDeps {
  shell: string;
  memory: CommandMemory;
  write: (data: string) => void;
  ask: (req: TerminalAssistRequest) => Promise<TerminalAssistAnswer>;
}

export class TerminalAssistant implements IDisposable {
  private state: AssistState = { ghost: null, card: null };
  private readonly listeners = new Set<() => void>();
  private readonly subs: IDisposable[];
  private previous: string | null = null;
  /// Goes up to abandon whatever answer is on its way.
  private asking = 0;
  /// Keys typed since an Enter that is being held, to send on in order.
  private held: string[] | null = null;
  /// A `#` was typed or pasted on this line. The screen can be a few keys
  /// behind, so it alone can't say whether Enter should be held.
  private hash = false;
  /// The newest block when the card's answer came; a later one retires it.
  private answeredAt = 0;
  private disposed = false;

  constructor(
    private readonly term: Terminal,
    private readonly tracker: BlockTracker,
    private readonly deps: AssistDeps,
  ) {
    tracker.onFinish = (block) => {
      if (!block.saved) return;
      deps.memory.add({ command: block.command, folder: block.folder, previous: this.previous, exitCode: block.exitCode });
      this.previous = block.command;
    };
    this.subs = [term.onWriteParsed(() => this.update()), term.onScroll(() => this.update())];
  }

  dispose(): void {
    this.disposed = true;
    this.asking += 1;
    this.tracker.onFinish = null;
    this.subs.forEach((s) => s.dispose());
    this.listeners.clear();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getState = (): AssistState => this.state;

  /// False when the key was used here and the shell shouldn't see it.
  onKey(e: Pick<KeyboardEvent, 'type' | 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>): boolean {
    if (e.type !== 'keydown' || e.key !== 'ArrowRight') return true;
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return true;
    // Worked out afresh: what is showing may be a keystroke behind.
    this.update();
    const { ghost } = this.state;
    if (!ghost) return true;
    this.deps.write(ghost);
    this.set({ ghost: null });
    return false;
  }

  /// Everything typed passes through here on its way to the shell.
  onInput(data: string): void {
    if (this.held) {
      this.held.push(data);
      return;
    }
    const { card } = this.state;
    const describing = card?.kind === 'describe' && card.state === 'thinking';
    if (data === '\r') {
      if (describing) return;
      const line = this.tracker.typed();
      if (line && (this.hash || line.text.startsWith('#'))) {
        this.held = [];
        this.whenDrawn(() => this.enterRequest());
        return;
      }
      this.hash = false;
    } else if (describing) {
      // Editing the request means the answer on its way is to something else.
      this.dismiss();
    }
    if (data.includes('#')) this.hash = true;
    this.deps.write(data);
  }

  fix(id: number): void {
    const block = this.tracker.block(id);
    if (!block || !block.exitCode) return;
    const { command, folder, exitCode } = block;
    void this.request('fix', command, {
      kind: 'fix',
      command,
      output: this.tracker.text(id, 'output'),
      exitCode,
      shell: this.deps.shell,
      folder,
    });
  }

  /// Puts the card's command at the prompt, in place of what is there.
  use(): void {
    const { card } = this.state;
    if (!card?.command || !this.tracker.typed()) return;
    this.place(card.command);
    this.set({ card: { ...card, placed: true } });
  }

  dismiss(): void {
    this.asking += 1;
    this.set({ card: null });
  }

  /// Runs `then` once the line has stopped changing.
  private whenDrawn(then: () => void, before: string | null = null, tries = 8): void {
    setTimeout(() => {
      if (this.disposed) return;
      const now = JSON.stringify(this.tracker.typed());
      if (now === before || tries === 0) then();
      else this.whenDrawn(then, now, tries - 1);
    }, ECHO_MS / 2);
  }

  private enterRequest(): void {
    const later = this.held ?? [];
    this.held = null;
    this.hash = false;
    const line = this.tracker.typed();
    const text = line ? (line.text + line.after).trim() : '';
    const request = /^#\s+(\S.*)$/.exec(text)?.[1];
    if (request) {
      void this.request('describe', request, {
        kind: 'describe',
        request,
        shell: this.deps.shell,
        folder: this.tracker.folder(),
      });
    } else this.deps.write('\r');
    // A second Enter does nothing while an answer is on its way.
    later.forEach((data) => this.onInput(data));
  }

  private async request(kind: AssistCard['kind'], subject: string, req: TerminalAssistRequest): Promise<void> {
    const mine = ++this.asking;
    const card: AssistCard = { kind, subject, state: 'thinking', message: '', command: null, placed: false };
    this.set({ card, ghost: null });
    const answer = await this.deps.ask(req).catch(
      (err: unknown): TerminalAssistAnswer => ({ ok: false, error: err instanceof Error ? err.message : String(err) }),
    );
    if (mine !== this.asking) return;
    this.answeredAt = this.tracker.lastId();
    if (!answer.ok) {
      this.set({ card: { ...card, state: 'failed', message: answer.error } });
      return;
    }
    // Only over an empty line, or the request it answers. Anything else there
    // is the user's, and the card offers a button instead.
    const line = this.tracker.typed();
    const typed = line ? (line.text + line.after).trim() : null;
    const free = typed === '' || (kind === 'describe' && typed === `# ${subject}`);
    const placed = answer.command !== null && free;
    if (answer.command !== null && free) this.place(answer.command);
    this.set({ card: { ...card, state: 'done', message: answer.why, command: answer.command, placed } });
  }

  private place(command: string): void {
    this.deps.write(CLEAR_LINE + command);
  }

  private update(): void {
    const { card } = this.state;
    const stale = card && card.state !== 'thinking' && this.tracker.lastId() > this.answeredAt;
    this.set({ ghost: this.ghost(), ...(stale ? { card: null } : {}) });
  }

  private ghost(): string | null {
    const { baseY, viewportY } = this.term.buffer.active;
    if (viewportY !== baseY || this.state.card?.state === 'thinking') return null;
    const line = this.tracker.typed();
    // Text after the cursor is the rest of the line, or a suggestion from
    // something else (Kiro, zsh-autosuggestions), and one is enough.
    if (!line || line.after) return null;
    const command = this.deps.memory.suggest(line.text, { folder: this.tracker.folder(), previous: this.previous });
    return command ? command.slice(line.text.length) : null;
  }

  private set(next: Partial<AssistState>): void {
    const state = { ...this.state, ...next };
    if (state.ghost === this.state.ghost && state.card === this.state.card) return;
    this.state = state;
    this.listeners.forEach((l) => l());
  }
}
