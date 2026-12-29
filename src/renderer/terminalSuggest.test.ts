import { describe, expect, it } from 'vitest';
import { CommandMemory } from './terminalSuggest';

const here = { folder: 'acme', previous: null };
const ran = (command: string, over = {}) => ({ command, folder: 'acme', previous: null, exitCode: 0, ...over });

describe('CommandMemory', () => {
  it('suggests the newest match, putting what ran here above the history file', () => {
    const m = new CommandMemory();
    m.add(ran('git status'));
    m.addHistory(['git stash', 'git stage .', 'git status']);
    expect(m.suggest('git sta', here)).toBe('git status');
    expect(m.suggest('git stas', here)).toBe('git stash');
    expect(m.suggest('git sta', { folder: 'other', previous: null })).toBe('git status');
  });

  it('prefers what usually follows the last command, then what ran in this folder', () => {
    const m = new CommandMemory();
    m.add(ran('npm test', { previous: 'npm install' }));
    m.add(ran('npm run build'));
    m.add(ran('npm publish', { folder: 'other' }));
    expect(m.suggest('npm', here)).toBe('npm run build');
    expect(m.suggest('npm', { folder: 'acme', previous: 'npm install' })).toBe('npm test');
  });

  it('leaves out a command that has only failed, but not one that was stopped or has worked', () => {
    const m = new CommandMemory();
    m.addHistory(['gti status']);
    m.add(ran('gti status', { exitCode: 127 }));
    m.add(ran('npm test'));
    m.add(ran('npm test', { exitCode: 1 }));
    m.add(ran('tail -f log', { exitCode: 130 }));
    expect(m.suggest('gt', here)).toBeNull();
    expect(m.suggest('npm', here)).toBe('npm test');
    expect(m.suggest('tail', here)).toBe('tail -f log');
  });

  it('says nothing for an empty line, a whole command, a request or a private command', () => {
    const m = new CommandMemory();
    m.add(ran('ls'));
    m.add(ran(' export KEY=abc'));
    m.add(ran('# find it'));
    m.add(ran('for a in b\ndo c'));
    for (const typed of ['', ' ', 'ls', ' ex', '#', 'for']) expect(m.suggest(typed, here)).toBeNull();
  });
});
