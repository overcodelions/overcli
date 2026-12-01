import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { changedSinceSnapshot, revertSnapshotChange, snapshotWorktree } from './worktreeSnapshot';

const ENV_KEYS = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'] as const;
const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

beforeAll(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  });
});

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

let repo: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
const write = (file: string, text: string) => writeFileSync(join(repo, file), text);

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'overcli-changed-test-'));
  git('init', '-q', '-b', 'main');
  write('a.txt', 'one\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'start');
  write('a.txt', 'mine\n');
});

afterEach(() => rmSync(repo, { recursive: true, force: true }));

async function save() {
  const snap = await snapshotWorktree(repo);
  if (!snap.ok) throw new Error(snap.error);
  return snap.snapshot;
}

describe('changedSinceSnapshot', () => {
  it('is false while nothing has moved, uncommitted edits and all', async () => {
    const snap = await save();
    expect(await changedSinceSnapshot(repo, snap)).toEqual({ ok: true, changed: false });
  });

  it('sees an edit, a new untracked file, or a commit', async () => {
    const snap = await save();
    write('a.txt', 'worker\n');
    expect(await changedSinceSnapshot(repo, snap)).toEqual({ ok: true, changed: true });
    write('a.txt', 'mine\n');
    write('new.txt', 'added\n');
    expect(await changedSinceSnapshot(repo, snap)).toEqual({ ok: true, changed: true });
    rmSync(join(repo, 'new.txt'));
    git('commit', '-q', '-am', 'commit the edit');
    expect(await changedSinceSnapshot(repo, snap)).toEqual({ ok: true, changed: true });
  });

  it('leaves the real index alone', async () => {
    const snap = await save();
    write('b.txt', 'untracked\n');
    await changedSinceSnapshot(repo, snap);
    expect(git('diff', '--cached', '--name-only')).toBe('');
  });
});

describe('revertSnapshotChange', () => {
  const read = (file: string) => readFileSync(join(repo, file), 'utf8');
  const lines = (n: number, tag = '') => Array.from({ length: n }, (_, i) => `line ${i + 1}${i === 0 ? tag : ''}`).join('\n') + '\n';

  beforeEach(() => {
    write('notes.md', lines(12));
    git('add', 'notes.md');
    git('commit', '-q', '-m', 'notes');
  });

  it('reverses only the worker\'s change, staged or not, and keeps what others changed since', async () => {
    const before = await save();
    // The worker: edits a tracked file and stages it, adds a new one.
    write('notes.md', lines(12, ' (worker)'));
    git('add', 'notes.md');
    write('worker.txt', 'new\n');
    const after = await save();
    // Meanwhile, elsewhere: the thread's agent edits the bottom of the file
    // and another file.
    write('notes.md', read('notes.md').replace('line 12', 'line 12 (agent)'));
    write('a.txt', 'agent\n');

    expect(await revertSnapshotChange(repo, before, after)).toEqual({ ok: true, files: 2 });
    expect(read('notes.md')).toBe(lines(12).replace('line 12', 'line 12 (agent)'));
    expect(existsSync(join(repo, 'worker.txt'))).toBe(false);
    expect(read('a.txt')).toBe('agent\n');
    expect(git('diff', '--cached', '--name-only')).toBe('');
  });

  it('refuses and changes nothing when the same lines were changed again', async () => {
    const before = await save();
    write('notes.md', lines(12, ' (worker)'));
    const after = await save();
    write('notes.md', lines(12, ' (agent)'));
    const res = await revertSnapshotChange(repo, before, after);
    expect(res.ok).toBe(false);
    expect(read('notes.md')).toBe(lines(12, ' (agent)'));
  });

  it('reverses a change to a file that is not UTF-8, byte for byte', async () => {
    const latin1 = (text: string) => Buffer.from(text, 'latin1');
    writeFileSync(join(repo, 'menu.txt'), latin1('caf\xe9\ncr\xe8me\n'));
    const before = await save();
    writeFileSync(join(repo, 'menu.txt'), latin1('caf\xe9 au lait\ncr\xe8me\n'));
    const after = await save();
    expect(await revertSnapshotChange(repo, before, after)).toEqual({ ok: true, files: 1 });
    expect(readFileSync(join(repo, 'menu.txt')).equals(latin1('caf\xe9\ncr\xe8me\n'))).toBe(true);
  });

  it('takes a wholly staged change out of the index in one go', async () => {
    const before = await save();
    write('notes.md', lines(12, ' (worker)'));
    write('worker.txt', 'new\n');
    git('add', '-A');
    const after = await save();
    expect(await revertSnapshotChange(repo, before, after)).toEqual({ ok: true, files: 2 });
    expect(read('notes.md')).toBe(lines(12));
    expect(existsSync(join(repo, 'worker.txt'))).toBe(false);
    expect(git('diff', '--cached', '--name-only')).not.toContain('notes.md');
    expect(git('diff', '--cached', '--name-only')).not.toContain('worker.txt');
  });

  it('leaves the index alone when the worker staged nothing', async () => {
    const staged = git('diff', '--cached', '--name-only');
    const before = await save();
    write('notes.md', lines(12, ' (worker)'));
    write('worker.txt', 'new\n');
    const after = await save();
    expect(await revertSnapshotChange(repo, before, after)).toEqual({ ok: true, files: 2 });
    expect(read('notes.md')).toBe(lines(12));
    expect(existsSync(join(repo, 'worker.txt'))).toBe(false);
    expect(git('diff', '--cached', '--name-only')).toBe(staged);
  });

  it('says nothing changed when the two saves are the same', async () => {
    const before = await save();
    const after = await save();
    expect(await revertSnapshotChange(repo, before, after)).toEqual({ ok: true, files: 0 });
  });
});
