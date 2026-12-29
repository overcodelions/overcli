// Groups a terminal's text into blocks: one command and what it printed.
//
// The shell prints invisible marks around each command (main/shellIntegration.ts
// says what they are and why they carry a key). This listens for them as xterm
// parses the output, and pins each boundary to its line with an xterm marker,
// which follows that line through scrolling and rewrapping. Text is only read
// back out of the terminal when someone asks for it.
//
// No DOM in here, so it can be tested against a real xterm without a screen.

import type { IBuffer, IDisposable, IMarker, Terminal } from '@xterm/xterm';

const MARK_OSC = 6973;

export type BlockPart = 'command' | 'output' | 'both';

export interface TerminalBlock {
  id: number;
  command: string;
  /// Null while it runs, or when the shell never said how it ended.
  exitCode: number | null;
  running: boolean;
  /// The shell reported it, so it wasn't being kept out of history.
  saved: boolean;
  /// The name of the folder it ran in, when the shell says.
  folder: string;
}

interface Block extends TerminalBlock {
  start: IMarker;
  /// The first line of output.
  output: IMarker;
  /// The line after the last whole line of output. Null while running.
  end: IMarker | null;
  /// Output with no newline at its end shares a line with the next prompt.
  /// This is its part of that line, and how many cells it covers.
  tail: string;
  tailCells: number;
  /// Lines of output, counted once it has finished.
  lines: number | null;
}

/// A piece of a match on one row; a match has more than one when it wraps.
export interface MatchPart {
  row: number;
  column: number;
  cells: number;
}

/// Past this many matches a search stops looking.
export const FIND_LIMIT = 1000;

/// Where a block sits in the buffer: `end` is the row after its last.
export interface BlockRows {
  block: TerminalBlock;
  start: number;
  /// The row after the command's last. A blank one may follow before the output.
  commandEnd: number;
  output: number;
  end: number;
}

interface Prompt {
  start: IMarker;
  folder: string;
  /// Where typing began, when the shell says.
  /// `prompt` is the text before it, to tell when something has redrawn the line.
  input: { marker: IMarker; column: number; prompt: string } | null;
}

export class BlockTracker implements IDisposable {
  private blocks: Block[] = [];
  private prompt: Prompt | null = null;
  private lateCommand: string | null = null;
  private nextId = 1;
  private lastFolder = '';
  /// Called as each command finishes.
  onFinish: ((block: TerminalBlock) => void) | null = null;
  private selectedId: number | null = null;
  private readonly handler: IDisposable;

  constructor(
    private readonly term: Terminal,
    private readonly key: string,
  ) {
    this.handler = term.parser.registerOscHandler(MARK_OSC, (data) => {
      this.onMark(data);
      return true;
    });
  }

  dispose(): void {
    this.handler.dispose();
  }

  /// Every block still in the scrollback, oldest first.
  rows(): BlockRows[] {
    const out: BlockRows[] = [];
    for (const block of this.live()) {
      const end = this.endRow(block) + (block.tailCells > 0 ? 1 : 0);
      const start = block.start.line;
      if (end <= start) continue;
      out.push({ block, start, commandEnd: this.commandEnd(block), output: Math.max(block.output.line, start + 1), end });
    }
    return out;
  }

  /// The row of the prompt waiting for a command, if one is.
  promptRow(): number | null {
    return this.prompt && !this.prompt.start.isDisposed && !this.running() ? this.prompt.start.line : null;
  }

  block(id: number): TerminalBlock | null {
    return this.lookUp(id) ?? null;
  }

  /// How many lines a finished command printed. Null while it runs.
  lineCount(id: number): number | null {
    const block = this.lookUp(id);
    if (!block || block.running) return null;
    if (block.lines === null) {
      const output = this.outputText(block);
      block.lines = output ? output.split('\n').length : 0;
    }
    return block.lines;
  }

  /// Every place a block's output has `query`, ignoring case, in order.
  find(id: number, query: string): MatchPart[][] {
    const block = this.lookUp(id);
    if (!block || !query) return [];
    const wanted = query.toLowerCase();
    const { cols, buffer } = this.term;
    const whole = this.endRow(block);
    const end = whole + Math.ceil(block.tailCells / cols);
    const out: MatchPart[][] = [];
    for (let row = block.output.line; row < end && out.length < FIND_LIMIT; ) {
      let next = row + 1;
      while (next < end && buffer.normal.getLine(next)?.isWrapped) next += 1;
      let text = '';
      for (let r = row; r < next; r++) text += buffer.normal.getLine(r)?.translateToString(false) ?? '';
      if (text.toLowerCase().includes(wanted)) {
        // The prompt after output with no newline isn't part of it.
        const cells = row >= whole ? block.tailCells : (next - row) * cols;
        out.push(...this.matchesIn(row, cells, wanted, FIND_LIMIT - out.length));
      }
      row = next;
    }
    return out;
  }

  /// One line's matches, by cell: a wide character is one of text but two cells.
  private matchesIn(row: number, cells: number, wanted: string, limit: number): MatchPart[][] {
    const { cols, buffer } = this.term;
    let text = '';
    const from: Array<{ row: number; column: number; cells: number }> = [];
    for (let i = 0; i < cells; i++) {
      const at = { row: row + Math.floor(i / cols), column: i % cols };
      const cell = buffer.normal.getLine(at.row)?.getCell(at.column);
      if (!cell || cell.getWidth() === 0) continue;
      const chars = (cell.getChars() || ' ').toLowerCase();
      text += chars;
      for (let c = 0; c < chars.length; c++) from.push({ ...at, cells: cell.getWidth() });
    }
    const out: MatchPart[][] = [];
    for (let i = text.indexOf(wanted); i >= 0 && out.length < limit; i = text.indexOf(wanted, i + wanted.length)) {
      const parts: MatchPart[] = [];
      for (const c of from.slice(i, i + wanted.length)) {
        const last = parts[parts.length - 1];
        if (last?.row === c.row) last.cells = c.column + c.cells - last.column;
        else parts.push({ ...c });
      }
      out.push(parts);
    }
    return out;
  }

  /// The newest block's id, whether or not it is still in the scrollback.
  lastId(): number {
    return this.nextId - 1;
  }

  /// The folder the shell is in.
  folder(): string {
    return this.lastFolder;
  }

  /// What has been typed at the prompt up to the cursor, and what follows it.
  /// Null when nothing is waiting for a command, or the line isn't plainly one
  /// being typed (a history search, a second line).
  typed(): { text: string; after: string } | null {
    const input = this.prompt?.input;
    const buffer = this.term.buffer.active;
    if (!input || input.marker.isDisposed || this.running() || buffer.type === 'alternate') return null;
    const start = input.marker.line;
    const cursor = buffer.baseY + buffer.cursorY;
    if (cursor < start || (cursor === start && buffer.cursorX < input.column)) return null;
    if (this.textBefore(start, input.column) !== input.prompt) return null;
    let text = '';
    for (let row = start; row <= cursor; row++) {
      const line = buffer.getLine(row);
      if (!line || (row > start && !this.carriesOn(row))) return null;
      const from = row === start ? input.column : 0;
      text += line.translateToString(false, from, row === cursor ? buffer.cursorX : undefined);
    }
    let after = buffer.getLine(cursor)?.translateToString(false, buffer.cursorX) ?? '';
    for (let row = cursor + 1; this.carriesOn(row); row++) after += buffer.getLine(row)!.translateToString(false);
    return { text, after: after.trimEnd() };
  }

  /// Whether a row is the one above it wrapped round. zsh wraps the line being
  /// typed itself, which xterm doesn't count, but leaves the row above full.
  private carriesOn(row: number): boolean {
    const buffer = this.term.buffer.active;
    const line = buffer.getLine(row);
    if (!line) return false;
    return line.isWrapped || !!buffer.getLine(row - 1)?.getCell(this.term.cols - 1)?.getChars();
  }

  private textBefore(row: number, column: number): string {
    return this.term.buffer.active.getLine(row)?.translateToString(false, 0, column) ?? '';
  }

  /// What copying that part should give: the command as typed, without the
  /// prompt, and the output with wrapped lines joined back up.
  text(id: number, part: BlockPart): string {
    const block = this.lookUp(id);
    if (!block) return '';
    if (part === 'command') return block.command;
    const output = this.outputText(block);
    if (part === 'output') return output;
    return output ? `${block.command}\n${output}` : block.command;
  }

  /// Highlights that part in the terminal.
  select(id: number, part: BlockPart): void {
    const block = this.lookUp(id);
    if (!block) return;
    const from = part === 'output' ? block.output.line : block.start.line;
    const wholeRows = (part === 'command' ? this.commandEnd(block) : this.endRow(block)) - from;
    const cells = wholeRows * this.term.cols + (part === 'command' ? 0 : block.tailCells);
    this.selectedId = id;
    if (cells > 0) this.term.select(0, from, cells);
    else this.term.clearSelection();
  }

  /// Selects the block before or after the one last selected, scrolling to it.
  /// Starts from the newest; going past it returns to the prompt.
  step(direction: -1 | 1): void {
    const rows = this.rows();
    const at = this.term.hasSelection() ? rows.findIndex((r) => r.block.id === this.selectedId) : -1;
    const next = at === -1 ? (direction === -1 ? rows.length - 1 : rows.length) : at + direction;
    const target = rows[Math.max(0, next)];
    if (!target) {
      this.term.clearSelection();
      this.term.scrollToBottom();
      return;
    }
    this.select(target.block.id, 'both');
    const top = this.term.buffer.active.viewportY;
    if (target.start < top || target.end > top + this.term.rows) this.term.scrollToLine(target.start);
  }

  private live(): Block[] {
    this.blocks = this.blocks.filter(
      (b) => !b.start.isDisposed && !b.output.isDisposed && !b.end?.isDisposed,
    );
    return this.blocks;
  }

  private lookUp(id: number): Block | undefined {
    return this.live().find((b) => b.id === id);
  }

  private commandEnd(block: Block): number {
    const start = block.start.line;
    let row = Math.max(block.output.line, start + 1);
    while (row > start + 1 && this.isBlank(row - 1)) row -= 1;
    return row;
  }

  private isBlank(row: number): boolean {
    return !this.term.buffer.normal.getLine(row)?.translateToString(true).trim();
  }

  private endRow(block: Block): number {
    if (block.end) return block.end.line;
    const { baseY, cursorY, cursorX } = this.term.buffer.normal;
    return baseY + cursorY + (cursorX > 0 ? 1 : 0);
  }

  private outputText(block: Block): string {
    const lines = readLines(this.term.buffer.normal, block.output.line, this.endRow(block));
    if (block.tail) lines.push(block.tail);
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    return lines.join('\n');
  }

  private onMark(data: string): void {
    const [key, kind, ...rest] = data.split(';');
    if (key !== this.key) return;
    const text = rest.length > 0 ? unescapeCommand(rest.join(';')) : null;
    // A full-screen program that died without leaving its screen: nothing
    // there belongs in the scrollback, so there is no block to finish.
    if (this.term.buffer.active.type === 'alternate') {
      this.blocks = this.blocks.filter((b) => !b.running);
      this.prompt = null;
      return;
    }
    if (kind === 'P') this.onPrompt(text ?? '');
    else if (kind === 'I') this.onInput();
    else if (kind === 'X') this.onCommand(text);
    else if (kind === 'L') this.lateCommand = text ?? '';
    else if (kind === 'D') this.onDone(text);
  }

  private onPrompt(folder: string): void {
    this.finish(null);
    this.prompt?.start.dispose();
    this.prompt?.input?.marker.dispose();
    this.lastFolder = folder;
    this.prompt = { start: this.markCursorLine(), folder, input: null };
  }

  private onInput(): void {
    if (!this.prompt || this.running()) return;
    this.prompt.input?.marker.dispose();
    const { baseY, cursorX, cursorY } = this.term.buffer.active;
    this.prompt.input = {
      marker: this.term.registerMarker(0),
      column: cursorX,
      prompt: this.textBefore(baseY + cursorY, cursorX),
    };
  }

  private onCommand(text: string | null): void {
    // bash can announce each half of a pipeline.
    if (this.running()) return;
    const output = this.term.registerMarker(0);
    const command = text ?? this.typedText(output.line);
    let start = this.prompt?.start;
    // Clearing the screen at the prompt takes the prompt's marker with it, so
    // work back from the output to the line the command was typed on.
    if (!start || start.isDisposed) {
      const last = output.line - (this.isBlank(output.line - 1) ? 1 : 0);
      let row = Math.max(0, last - command.split('\n').length);
      const buffer = this.term.buffer.active;
      while (row > 0 && buffer.getLine(row)?.isWrapped) row -= 1;
      start = this.term.registerMarker(row - output.line);
    }
    this.begin(command, start, output, text !== null);
  }

  private onDone(status: string | null): void {
    const late = this.lateCommand;
    this.lateCommand = null;
    const input = this.prompt?.input;
    if (late !== null && !this.running() && this.prompt && input && !input.marker.isDisposed) {
      // Nothing said where this one's output began: it is the first line that
      // isn't the typed one wrapping round or carrying on after a `> `.
      const buffer = this.term.buffer.active;
      const cursor = buffer.baseY + buffer.cursorY;
      let row = input.marker.line + 1;
      let carriesOn = true;
      // Each line has to come later in the command than the one before.
      let matched = 0;
      while (row < cursor) {
        const line = buffer.getLine(row);
        if (!line?.isWrapped) {
          const typed = /^> (.*?)\\?$/.exec(line?.translateToString(true) ?? '')?.[1]?.trim();
          const part = typed?.slice(0, this.term.cols - 3);
          const at = part ? late.indexOf(part, matched) : -1;
          carriesOn = !!part && at >= 0;
          if (part && carriesOn) matched = at + part.length;
        }
        if (!carriesOn) break;
        row += 1;
      }
      if (!this.prompt.start.isDisposed) {
        this.begin(late, this.prompt.start, this.term.registerMarker(row - cursor), true);
      }
    }
    const code = status === null ? NaN : Number.parseInt(status, 10);
    this.finish(Number.isNaN(code) ? null : code);
  }

  private running(): Block | undefined {
    const last = this.blocks[this.blocks.length - 1];
    return last?.running ? last : undefined;
  }

  private begin(command: string, start: IMarker, output: IMarker, saved: boolean): void {
    const folder = this.prompt?.folder ?? '';
    this.prompt?.input?.marker.dispose();
    this.prompt = null;
    this.live();
    this.blocks.push({
      id: this.nextId++,
      command,
      exitCode: null,
      running: true,
      saved,
      folder,
      start,
      output,
      end: null,
      tail: '',
      tailCells: 0,
      lines: null,
    });
  }

  private finish(exitCode: number | null): void {
    const block = this.running();
    if (!block) return;
    block.running = false;
    block.exitCode = exitCode;
    this.onFinish?.(block);
    const buffer = this.term.buffer.active;
    const cursor = buffer.baseY + buffer.cursorY;
    if (buffer.cursorX > 0) {
      const end = this.markCursorLine();
      block.end = end;
      block.tailCells = (cursor - end.line) * this.term.cols + buffer.cursorX;
      let tail = '';
      for (let row = end.line; row < cursor; row++) tail += buffer.getLine(row)?.translateToString(false) ?? '';
      tail += buffer.getLine(cursor)?.translateToString(false, 0, buffer.cursorX) ?? '';
      block.tail = tail.trimEnd();
      return;
    }
    block.end = this.term.registerMarker(0);
    this.takeZshPercent(block, cursor);
  }

  /// zsh ends output that had no newline with an inverse `%` of its own. It
  /// has moved to the next line by the time we hear of it, so take it back out.
  private takeZshPercent(block: Block, cursor: number): void {
    const buffer = this.term.buffer.active;
    const last = cursor - 1;
    const line = last >= block.output.line ? buffer.getLine(last) : undefined;
    if (!line) return;
    let column = this.term.cols - 1;
    while (column >= 0 && !line.getCell(column)?.getChars().trim()) column -= 1;
    const cell = column >= 0 ? line.getCell(column) : undefined;
    if (!cell?.isInverse() || !/^[%#]$/.test(cell.getChars())) return;
    let row = last;
    while (row > block.output.line && buffer.getLine(row)?.isWrapped) row -= 1;
    let tail = '';
    for (let r = row; r < last; r++) tail += buffer.getLine(r)?.translateToString(false) ?? '';
    tail += line.translateToString(false, 0, column);
    block.end?.dispose();
    block.end = this.term.registerMarker(row - cursor);
    block.tail = tail.trimEnd();
    block.tailCells = (last - row) * this.term.cols + column;
  }

  /// Marks the first row of the line the cursor is on, which may have wrapped.
  private markCursorLine(): IMarker {
    const buffer = this.term.buffer.active;
    const cursor = buffer.baseY + buffer.cursorY;
    let row = cursor;
    while (row > 0 && buffer.getLine(row)?.isWrapped) row -= 1;
    return this.term.registerMarker(row - cursor);
  }

  /// The command read off the screen, for when the shell didn't report it.
  private typedText(outputRow: number): string {
    const input = this.prompt?.input;
    if (!input || input.marker.isDisposed) return '';
    const lines = readLines(this.term.buffer.active, input.marker.line, outputRow);
    return lines
      .map((l, i) => (i === 0 ? l.slice(input.column) : l.replace(/^> /, '')))
      .join('\n')
      .trim();
  }
}

/// Buffer rows `from` up to (not including) `to`, as the lines the program
/// printed: rows the terminal wrapped are joined back together.
function readLines(buffer: IBuffer, from: number, to: number): string[] {
  const lines: string[] = [];
  for (let row = Math.max(0, from); row < to; row++) {
    const line = buffer.getLine(row);
    if (!line) break;
    const wrapsOn = row + 1 < to && buffer.getLine(row + 1)?.isWrapped === true;
    const text = line.translateToString(!wrapsOn);
    if (line.isWrapped && lines.length > 0) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  return lines.map((l) => l.trimEnd());
}

/// A long path in a command cut to its last two parts, for showing. Copying
/// still gives the command as it was typed.
export function shortenPaths(command: string): string {
  return command.replace(
    /(^|\s)("~?\/[^"$`\n]*"|'\/[^'\n]*'|~?\/(?:\\.|[^\s"'\\;|&()<>])*)(?=$|[\s;|&)])/g,
    (whole, before: string, word: string) => {
      const parts = word.replace(/^["']|["']$/g, '').split('/').filter(Boolean);
      return word.length > 40 && parts.length > 3 ? `${before}…/${parts.slice(-2).join('/')}` : whole;
    },
  );
}

export function unescapeCommand(text: string): string {
  return text
    .replace(/\\([\\nt])/g, (_m, c: string) => (c === 'n' ? '\n' : c === 't' ? '\t' : '\\'))
    .trimEnd();
}
