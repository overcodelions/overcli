import { afterEach, describe, expect, it, vi } from 'vitest';
import { Terminal } from '@xterm/xterm';
import type { TerminalAssistAnswer, TerminalAssistRequest } from '@shared/types';
import { BlockTracker } from './terminalBlocks';
import { TerminalAssistant } from './terminalAssistant';
import { CommandMemory } from './terminalSuggest';

const mark = (body: string) => `\x1b]6973;k;${body}\x07`;
const prompt = `${mark('P;acme')}$ ${mark('I')}`;
const ran = (cmd: string, out: string, status: number) => `${prompt}${cmd}\r\n${mark(`X;${cmd}`)}${out}${mark(`D;${status}`)}`;
const right = { type: 'keydown', key: 'ArrowRight', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false };

async function setup() {
  const term = new Terminal({ cols: 60, rows: 10, allowProposedApi: true });
  const tracker = new BlockTracker(term, 'k');
  const sent: string[] = [];
  const asked: TerminalAssistRequest[] = [];
  let answer!: (a: TerminalAssistAnswer) => void;
  const assistant = new TerminalAssistant(term, tracker, {
    shell: 'bash',
    memory: new CommandMemory(),
    write: (d) => sent.push(d),
    ask: (req) => {
      asked.push(req);
      return new Promise((r) => (answer = r));
    },
  });
  const show = (data: string) => new Promise<void>((r) => term.write(data, r));
  const reply = async (a: TerminalAssistAnswer) => {
    answer(a);
    await new Promise((r) => setTimeout(r, 0));
  };
  return { assistant, tracker, sent, asked, show, reply };
}

const settle = () => new Promise((r) => setTimeout(r, 160));
afterEach(() => vi.restoreAllMocks());

describe('the rest of a command', () => {
  it('shows once enough is typed, and → takes it without running it', async () => {
    const { assistant, sent, show } = await setup();
    await show(ran('acme deploy staging', 'ok\r\n', 0) + prompt);
    expect(assistant.getState().ghost).toBeNull();
    expect(assistant.onKey(right)).toBe(true);
    await show('acm');
    expect(assistant.getState().ghost).toBe('e deploy staging');
    expect(assistant.onKey({ ...right, altKey: true })).toBe(true);
    expect(assistant.onKey(right)).toBe(false);
    expect(sent).toEqual(['e deploy staging']);
  });

  it('stays out of the way when there is text after the cursor', async () => {
    const { assistant, show } = await setup();
    await show(`${ran('acme deploy', '', 0)}${prompt}acme d\x1b[3D`);
    expect(assistant.getState().ghost).toBeNull();
  });
});

describe('fixing a failed command', () => {
  it('sends that command and its output, and puts the answer at an empty prompt', async () => {
    const { assistant, tracker, sent, asked, show, reply } = await setup();
    await show(ran('gti status', 'gti: command not found\r\n', 127) + prompt);
    assistant.fix(tracker.rows()[0]!.block.id);
    expect(asked).toEqual([
      { kind: 'fix', command: 'gti status', output: 'gti: command not found', exitCode: 127, shell: 'bash', folder: 'acme' },
    ]);
    await reply({ ok: true, command: 'git status', why: 'gti is a typo.' });
    expect(sent).toEqual(['\x05\x15git status']);
    expect(assistant.getState().card).toMatchObject({ state: 'done', placed: true, message: 'gti is a typo.' });
    // The next command to run retires it.
    await show(ran('git status', '', 0) + prompt);
    expect(assistant.getState().card).toBeNull();
  });

  it('never replaces something being typed until asked to', async () => {
    const { assistant, tracker, sent, show, reply } = await setup();
    await show(`${ran('gti status', '', 127)}${prompt}vim no`);
    assistant.fix(tracker.rows()[0]!.block.id);
    await reply({ ok: true, command: 'git status', why: '' });
    expect(sent).toEqual([]);
    expect(assistant.getState().card).toMatchObject({ placed: false, command: 'git status' });
    assistant.use();
    expect(sent).toEqual(['\x05\x15git status']);
  });
});

describe('describing a command', () => {
  it('asks instead of pressing Enter, and swaps the request for the answer', async () => {
    const { assistant, sent, asked, show, reply } = await setup();
    await show(`${prompt}# what uses port 3000`);
    assistant.onInput('\r');
    assistant.onInput('\r');
    await settle();
    expect(asked).toEqual([{ kind: 'describe', request: 'what uses port 3000', shell: 'bash', folder: 'acme' }]);
    expect(sent).toEqual([]);
    await reply({ ok: true, command: 'lsof -i :3000', why: 'Lists it.' });
    expect(sent).toEqual(['\x05\x15lsof -i :3000']);
  });

  it('catches a request even when Enter comes before it is drawn', async () => {
    const { assistant, sent, asked, show } = await setup();
    await show(prompt);
    assistant.onInput('# free disk space');
    assistant.onInput('\r');
    await show('# free disk space');
    await settle();
    expect(asked).toMatchObject([{ request: 'free disk space' }]);
    expect(sent).toEqual(['# free disk space']);
  });

  it('keeps keys in order when a line with a # in it turns out to be a command', async () => {
    const { assistant, sent, asked, show } = await setup();
    await show(prompt);
    for (const data of ['open a#b', '\r', 'l', 's']) assistant.onInput(data);
    await show('open a#b');
    await settle();
    expect(sent).toEqual(['open a#b', '\r', 'l', 's']);
    expect(asked).toEqual([]);
  });

  it('drops the answer when the request is edited or cancelled first', async () => {
    const { assistant, sent, show, reply } = await setup();
    await show(`${prompt}# what uses port 3000`);
    assistant.onInput('\r');
    await settle();
    assistant.onInput('x');
    expect(assistant.getState().card).toBeNull();
    await reply({ ok: true, command: 'lsof -i :3000', why: '' });
    expect(sent).toEqual(['x']);
  });

  it('leaves the request where it is when there is no answer', async () => {
    const { assistant, sent, show, reply } = await setup();
    await show(`${prompt}# do the thing`);
    assistant.onInput('\r');
    await settle();
    await reply({ ok: false, error: 'No CLI is signed in.' });
    expect(sent).toEqual([]);
    expect(assistant.getState().card).toMatchObject({ state: 'failed', message: 'No CLI is signed in.' });
  });

  it('passes Enter on for anything else, a comment with no space and a program that is running included', async () => {
    const { assistant, sent, asked, show } = await setup();
    await show(`${prompt}ls`);
    assistant.onInput('\r');
    await show(`\r\n${prompt}#!note`);
    assistant.onInput('\r');
    await settle();
    await show(`\r\n${mark('X;cat')}# typed into cat`);
    assistant.onInput('\r');
    await settle();
    expect(sent).toEqual(['\r', '\r', '\r']);
    expect(asked).toEqual([]);
  });
});
