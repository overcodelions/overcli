// Finishes the command being typed from ones run before. No model: most
// commands are repeats, and this has to keep up with typing.
//
// What ran in this window is known in detail (where, after what, and whether
// it worked) and is kept in memory only. The shell's own history file fills in
// the rest.

export interface Ran {
  command: string;
  folder: string;
  /// The command before it in the same terminal.
  previous: string | null;
  exitCode: number | null;
}

interface Known {
  worked: boolean;
  failed: boolean;
  folders: Set<string>;
  after: Set<string>;
  order: number;
}

/// Stopped with Ctrl+C, which says nothing about the command.
const INTERRUPTED = 130;

export class CommandMemory {
  private readonly known = new Map<string, Known>();
  private order = 0;

  /// The history file's commands, oldest first. They rank below anything seen
  /// since, whenever they arrive.
  addHistory(commands: readonly string[]): void {
    commands.forEach((command, i) => {
      if (!this.known.has(command)) this.entry(command, i - commands.length);
    });
  }

  add(ran: Ran): void {
    // A leading space is how people keep a command out of history.
    if (!ran.command || /^\s|\n|^#/.test(ran.command)) return;
    const known = this.entry(ran.command, 0);
    known.order = ++this.order;
    if (ran.exitCode === 0) known.worked = true;
    else if (ran.exitCode !== null && ran.exitCode !== INTERRUPTED) known.failed = true;
    known.folders.add(ran.folder);
    if (ran.previous) known.after.add(ran.previous);
  }

  /// The whole command to suggest: one that usually follows the last, then one
  /// run in this folder, then the most recent. Never one that has only failed.
  suggest(typed: string, at: { folder: string; previous: string | null }): string | null {
    if (!typed.trim() || /^[\s#]/.test(typed)) return null;
    let best: string | null = null;
    let bestRank = -1;
    let bestOrder = 0;
    for (const [command, k] of this.known) {
      if (command.length <= typed.length || !command.startsWith(typed)) continue;
      if (k.failed && !k.worked) continue;
      const rank = (at.previous !== null && k.after.has(at.previous) ? 2 : 0) + (k.folders.has(at.folder) ? 1 : 0);
      if (rank > bestRank || (rank === bestRank && k.order > bestOrder)) {
        best = command;
        bestRank = rank;
        bestOrder = k.order;
      }
    }
    return best;
  }

  private entry(command: string, order: number): Known {
    let known = this.known.get(command);
    if (!known) {
      known = { worked: false, failed: false, folders: new Set(), after: new Set(), order };
      this.known.set(command, known);
    }
    return known;
  }
}
