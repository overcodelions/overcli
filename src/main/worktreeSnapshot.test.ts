import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mergeBranchInto, restoreWorktreeSnapshot, snapshotRef, snapshotWorktree } from './worktreeSnapshot';

const ENV_KEYS = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'] as const;
const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

beforeAll(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  // No global config or hooks: these repos are scratch.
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

let root: string;
let repo: string;
const gitIn = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const git = (...args: string[]) => gitIn(repo, ...args);
const write = (file: string, text: string) => writeFileSync(join(repo, file), text);
const read = (file: string) => readFileSync(join(repo, file), 'utf8');

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'overcli-snap-test-')));
  repo = join(root, 'main');
  mkdirSync(repo);
  git('init', '-q', '-b', 'main');
  write('a.txt', 'one\n');
  write('gone.txt', 'tracked\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'start');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

async function snap() {
  const res = await snapshotWorktree(repo);
  if (!res.ok) throw new Error(res.error);
  return res.snapshot;
}

describe('snapshotWorktree / restoreWorktreeSnapshot', () => {
  it('puts edits, untracked files and HEAD back exactly, removing what the errand added', async () => {
    write('a.txt', 'mine\n');
    write('notes.txt', 'untracked but mine\n');
    git('rm', '-q', 'gone.txt');
    const s = await snap();
    expect(s.branch).toBe('refs/heads/main');
    // Taking it changed nothing.
    expect(read('a.txt')).toBe('mine\n');
    expect(git('status', '--porcelain')).toContain('notes.txt');

    // The errand edits, adds, commits, and leaves stray files in a new dir.
    write('a.txt', 'worker\n');
    write('worker.txt', 'added\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'worker');
    write('stray.txt', 'left behind\n');
    mkdirSync(join(repo, 'new/deep'), { recursive: true });
    write('new/deep/x.txt', 'x\n');

    expect(await restoreWorktreeSnapshot(repo, s)).toEqual({ ok: true });
    expect(git('rev-parse', 'HEAD')).toBe(s.head);
    expect(read('a.txt')).toBe('mine\n');
    expect(read('notes.txt')).toBe('untracked but mine\n');
    expect(existsSync(join(repo, 'gone.txt'))).toBe(false);
    expect(existsSync(join(repo, 'worker.txt'))).toBe(false);
    expect(existsSync(join(repo, 'stray.txt'))).toBe(false);
    expect(existsSync(join(repo, 'new'))).toBe(false);
    expect(git('diff', '--cached', '--name-only')).toBe('');
    // Used, so released to gc.
    expect(git('for-each-ref', 'refs/overcli/snapshots')).toBe('');
  });

  it('reports an unknown snapshot instead of touching anything', async () => {
    write('a.txt', 'mine\n');
    const res = await restoreWorktreeSnapshot(repo, { head: git('rev-parse', 'HEAD'), commit: '0'.repeat(40) });
    expect(res.ok).toBe(false);
    expect(read('a.txt')).toBe('mine\n');
  });

  it('refuses, touching nothing, when another branch is checked out', async () => {
    const s = await snap();
    git('checkout', '-q', '-b', 'fix/b');
    write('b.txt', 'other work\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'b');
    write('a.txt', 'uncommitted on b\n');
    const res = await restoreWorktreeSnapshot(repo, s);
    expect(res).toMatchObject({ ok: false });
    if (!res.ok) expect(res.error).toContain('fix/b');
    expect(read('a.txt')).toBe('uncommitted on b\n');
    expect(git('log', '-1', '--format=%s')).toBe('b');
    expect(git('for-each-ref', 'refs/overcli/snapshots')).toContain(s.commit);
  });

  it('refuses when the branch was rewritten past the snapshot', async () => {
    write('a.txt', 'two\n');
    git('commit', '-q', '-am', 'two');
    const s = await snap();
    git('reset', '-q', '--hard', 'HEAD~1');
    write('a.txt', 'rewritten\n');
    git('commit', '-q', '-am', 'rewritten');
    const res = await restoreWorktreeSnapshot(repo, s);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain(snapshotRef(s.commit));
    expect(read('a.txt')).toBe('rewritten\n');
  });

  it('works in a linked worktree', async () => {
    const wt = join(root, 'wt');
    git('worktree', 'add', '-q', '-b', 'feat/wt', wt);
    const main = repo;
    repo = wt;
    try {
      write('a.txt', 'mine in wt\n');
      const s = await snap();
      write('a.txt', 'worker\n');
      git('commit', '-q', '-am', 'worker');
      expect(await restoreWorktreeSnapshot(repo, s)).toEqual({ ok: true });
      expect(read('a.txt')).toBe('mine in wt\n');
      expect(git('rev-parse', 'HEAD')).toBe(s.head);
    } finally {
      repo = main;
    }
  });
});

describe('mergeBranchInto', () => {
  const workerBranch = (file: string, text: string) => {
    git('checkout', '-q', '-b', 'worker/x');
    write(file, text);
    git('add', '-A');
    git('commit', '-q', '-m', 'worker');
    git('checkout', '-q', 'main');
  };

  it('merges a clean branch', async () => {
    workerBranch('b.txt', 'from the worker\n');
    expect(await mergeBranchInto(repo, 'worker/x', 'main')).toEqual({ ok: true });
    expect(read('b.txt')).toBe('from the worker\n');
  });

  it('refuses onto a branch other than the one it was forked from', async () => {
    workerBranch('b.txt', 'from the worker\n');
    git('checkout', '-q', '-b', 'other');
    const res = await mergeBranchInto(repo, 'worker/x', 'main');
    expect(res.ok).toBe(false);
    expect(existsSync(join(repo, 'b.txt'))).toBe(false);
  });

  it('refuses on a dirty tree', async () => {
    workerBranch('b.txt', 'from the worker\n');
    write('a.txt', 'uncommitted\n');
    const res = await mergeBranchInto(repo, 'worker/x', 'main');
    expect(res.ok).toBe(false);
    expect(read('a.txt')).toBe('uncommitted\n');
    expect(existsSync(join(repo, 'b.txt'))).toBe(false);
  });

  it('does not run the repo hooks', async () => {
    workerBranch('b.txt', 'from the worker\n');
    const hooks = join(repo, '.githooks');
    mkdirSync(hooks);
    const marker = join(root, 'hook-ran');
    writeFileSync(join(hooks, 'post-merge'), `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
    git('config', 'core.hooksPath', hooks);
    expect(await mergeBranchInto(repo, 'worker/x', 'main')).toEqual({ ok: true });
    expect(existsSync(marker)).toBe(false);
  });

  it('backs out a conflicting merge and leaves the worktree as it was', async () => {
    workerBranch('a.txt', 'worker\n');
    write('a.txt', 'main\n');
    git('commit', '-q', '-am', 'main');
    const res = await mergeBranchInto(repo, 'worker/x', 'main');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('nothing changed');
    expect(existsSync(join(repo, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(read('a.txt')).toBe('main\n');
  });

  it('backs out a conflict in a linked worktree too', async () => {
    workerBranch('a.txt', 'worker\n');
    const wt = join(root, 'wt');
    git('worktree', 'add', '-q', '-b', 'feat/wt', wt);
    gitIn(wt, 'commit', '-q', '--allow-empty', '-m', 'noop');
    writeFileSync(join(wt, 'a.txt'), 'wt\n');
    gitIn(wt, 'commit', '-q', '-am', 'wt');
    const res = await mergeBranchInto(wt, 'worker/x', 'feat/wt');
    expect(res.ok).toBe(false);
    expect(() => gitIn(wt, 'rev-parse', '-q', '--verify', 'MERGE_HEAD')).toThrow();
    expect(readFileSync(join(wt, 'a.txt'), 'utf8')).toBe('wt\n');
  });
});
