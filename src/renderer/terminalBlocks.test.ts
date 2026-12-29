import { describe, expect, it } from 'vitest';
import { Terminal } from '@xterm/xterm';
import { BlockTracker, shortenPaths, unescapeCommand } from './terminalBlocks';

const KEY = 'k1';
const mark = (body: string, key = KEY) => `\x1b]6973;${key};${body}\x07`;
const command = (cmd: string, out: string, status = 0) =>
  `${mark('P')}$ ${cmd}\r\n${mark(`X;${cmd}`)}${out}${mark(`D;${status}`)}`;

function terminal(opts: { cols?: number; rows?: number; scrollback?: number } = {}) {
  const term = new Terminal({ cols: 20, rows: 6, allowProposedApi: true, ...opts });
  // xterm only has a selection once it is drawn on a page, so this stands in
  // for it: the same cells, read straight from the buffer.
  let picked: [number, number] | null = null;
  term.select = (column, row, length) => void (picked = [row * term.cols + column, length]);
  term.clearSelection = () => void (picked = null);
  term.hasSelection = () => picked !== null;
  term.getSelection = () => {
    if (!picked) return '';
    const [from, length] = picked;
    const lines: string[] = [];
    for (let at = from; at < from + length; at += term.cols) {
      const line = term.buffer.active.getLine(at / term.cols);
      lines.push(line?.translateToString(true, 0, Math.min(term.cols, from + length - at)) ?? '');
    }
    return lines.join('\n');
  };
  const tracker = new BlockTracker(term, KEY);
  const write = (data: string) => new Promise<void>((r) => term.write(data, r));
  return { term, tracker, write, ids: () => tracker.rows().map((r) => r.block.id) };
}

describe('BlockTracker', () => {
  it('ignores marks without the terminal key, as a printed file might contain', async () => {
    const { tracker, write } = terminal();
    await write(`${mark('P', 'other')}$ ls\r\n${mark('X;rm -rf ~', 'other')}out\r\n${mark('D;0', 'other')}`);
    expect(tracker.rows()).toEqual([]);
  });

  it('copies each part, and both with the command first', async () => {
    const { tracker, write, ids } = terminal();
    await write(command('ls', 'a\r\nb\r\n'));
    const [id] = ids();
    expect(tracker.text(id!, 'command')).toBe('ls');
    expect(tracker.text(id!, 'output')).toBe('a\nb');
    expect(tracker.text(id!, 'both')).toBe('ls\na\nb');
  });

  it('selects exactly one part, leaving out a prompt that shares the last line', async () => {
    const { term, tracker, write, ids } = terminal();
    await write(command('ls', 'a\r\nend') + `${mark('P')}$ `);
    const [id] = ids();
    tracker.select(id!, 'output');
    expect(term.getSelection()).toBe('a\nend');
    tracker.select(id!, 'command');
    expect(term.getSelection().trimEnd()).toBe('$ ls');
    tracker.select(id!, 'both');
    expect(term.getSelection()).toBe('$ ls\na\nend');
  });

  it('still has the right text after the window is made narrower', async () => {
    const { term, tracker, write, ids } = terminal();
    await write(command('ls', 'abcdefghijklmno\r\nz\r\n') + command('pwd', '/w\r\n') + `${mark('P')}$ `);
    term.resize(8, 6);
    const [a, b] = ids();
    expect(tracker.text(a!, 'output')).toBe('abcdefghijklmno\nz');
    expect(tracker.text(b!, 'both')).toBe('pwd\n/w');
  });

  it('finds where output starts when the shell only reports the command afterwards', async () => {
    const { tracker, write, ids } = terminal();
    await write(`${mark('P')}$ ${mark('I')}(echo a |\r\n> sort)\r\n> a\r\n${mark('L;(echo a | sort)')}${mark('D;0')}`);
    expect(tracker.text(ids()[0]!, 'output')).toBe('> a');
  });

  it('offers a running command and what it has printed so far', async () => {
    const { tracker, write } = terminal();
    await write(`${mark('P')}$ build\r\n${mark('X;build')}one\r\ntwo`);
    const [row] = tracker.rows();
    expect(row!.block).toMatchObject({ running: true, exitCode: null });
    expect(tracker.text(row!.block.id, 'output')).toBe('one\ntwo');
  });

  it('says which row is waiting for a command, and none while one runs', async () => {
    const { tracker, write } = terminal();
    expect(tracker.promptRow()).toBeNull();
    await write(command('ls', 'a\r\n') + `${mark('P')}$ `);
    expect(tracker.promptRow()).toBe(2);
    await write(`sleep 9\r\n${mark('X;sleep 9')}`);
    expect(tracker.promptRow()).toBeNull();
  });

  it('drops blocks that were cleared or scrolled away, and picks up after a cleared prompt', async () => {
    const { tracker, write } = terminal({ rows: 3, scrollback: 2 });
    await write(command('old', '1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n'));
    expect(tracker.rows()).toEqual([]);
    await write(`${mark('P')}$ \x1b[H\x1b[2J$ ls\r\n${mark('X;ls')}a\r\n${mark('D;0')}`);
    expect(tracker.rows().map((r) => tracker.text(r.block.id, 'both'))).toEqual(['ls\na']);
  });

  it('steps through blocks from the newest, and back to the prompt', async () => {
    const { term, tracker, write } = terminal({ rows: 4 });
    await write(command('one', '1\r\n') + command('two', '2\r\n') + command('three', '3\r\n') + `${mark('P')}$ `);
    tracker.step(-1);
    expect(term.getSelection()).toContain('three');
    tracker.step(-1);
    tracker.step(-1);
    tracker.step(-1);
    expect(term.getSelection()).toContain('one');
    expect(term.buffer.active.viewportY).toBe(0);
    tracker.step(1);
    expect(term.getSelection()).toContain('two');
    tracker.step(1);
    tracker.step(1);
    expect(term.hasSelection()).toBe(false);
    expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);
  });
});

describe('a blank line between the command and its output', () => {
  it('belongs to neither, and the folder comes from the prompt', async () => {
    const { term, tracker, write } = terminal();
    await write(`${mark('P;handoff')}$ ls\r\n\r\n${mark('X;ls')}a\r\n${mark('D;0')}`);
    const [row] = tracker.rows();
    expect(row).toMatchObject({ start: 0, commandEnd: 1, output: 2, end: 3, block: { folder: 'handoff' } });
    tracker.select(row!.block.id, 'command');
    expect(term.getSelection().trimEnd()).toBe('$ ls');
    expect(tracker.text(row!.block.id, 'both')).toBe('ls\na');
  });

  it('is allowed for when the prompt was cleared', async () => {
    const { tracker, write } = terminal();
    await write(`${mark('P')}$ \x1b[H\x1b[2J\r\n$ ls\r\n\r\n${mark('X;ls')}a\r\n${mark('D;0')}`);
    expect(tracker.rows()[0]).toMatchObject({ start: 1, commandEnd: 2, output: 3 });
  });
});

describe('what finished', () => {
  it('is reported once, saying whether the shell was keeping it out of history', async () => {
    const { tracker, write } = terminal();
    const seen: unknown[] = [];
    tracker.onFinish = (b) => seen.push([b.command, b.exitCode, b.saved]);
    await write(command('ls', 'a\r\n', 2) + `${mark('P')}$ ${mark('I')}secret\r\n${mark('X')}${mark('D;0')}${mark('P')}`);
    expect(seen).toEqual([['ls', 2, true], ['secret', 0, false]]);
  });
});

describe('searching and counting output', () => {
  const parts = (found: ReturnType<BlockTracker['find']>) => found.map((m) => m.map((p) => [p.row, p.column, p.cells]));

  it('finds each match in that block only, ignoring case, by cell', async () => {
    const { tracker, write, ids } = terminal();
    await write(command('grep err', 'an Err, err\r\n日本 err\r\n') + command('two', 'err\r\n'));
    // Not the command itself, nor the next block. The wide characters take two cells each.
    expect(parts(tracker.find(ids()[0]!, 'ERR'))).toEqual([[[1, 3, 3]], [[1, 8, 3]], [[2, 5, 3]]]);
    expect(tracker.find(ids()[0]!, '')).toEqual([]);
    expect(tracker.find(ids()[0]!, 'zzz')).toEqual([]);
  });

  it('follows a match round a wrapped line, and stops where the next prompt starts', async () => {
    const { tracker, write, ids } = terminal({ cols: 8 });
    await write(command('x', 'aaaaaabcde\r\n$ no') + `${mark('P')}$ no`);
    expect(parts(tracker.find(ids()[0]!, 'bcd'))).toEqual([[[1, 6, 2], [2, 0, 1]]]);
    expect(parts(tracker.find(ids()[0]!, 'no'))).toEqual([[[3, 2, 2]]]);
  });

  it('counts lines as printed, once the command has finished', async () => {
    const { tracker, write, ids } = terminal({ cols: 8 });
    await write(`${mark('P')}$ x\r\n${mark('X;x')}aaaaaaaaaaaa\r\nb\r\n`);
    expect(tracker.lineCount(ids()[0]!)).toBeNull();
    await write(mark('D;0'));
    expect(tracker.lineCount(ids()[0]!)).toBe(2);
  });
});

describe('shortenPaths', () => {
  it('cuts long paths only, quoted or not', () => {
    expect(shortenPaths('source "/Users/sam/Library/Application Support/Acme/handoff/setup.sh" -v')).toBe('source …/handoff/setup.sh -v');
    expect(shortenPaths('ls /Users/sam/projects/acme/services/billing/src | wc')).toBe('ls …/billing/src | wc');
    for (const same of ['cd ~/git/acme', 'curl https://acme.test/a/very/long/path/that/goes/on/and/on', 'echo "/a/$HOME/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/b/c"'])
      expect(shortenPaths(same)).toBe(same);
  });
});

describe('unescapeCommand', () => {
  it('undoes the shell side escaping', () => {
    expect(unescapeCommand('printf "a\\\\nb"; x\\ny\\tz')).toBe('printf "a\\nb"; x\ny\tz');
  });
});
