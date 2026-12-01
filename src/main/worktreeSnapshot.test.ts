import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SNAPSHOT_KEEP_MS, dropSnapshots, mergeBranchInto, pruneSnapshots, restoreWorktreeSnapshot, snapshotRef, snapshotWorktree } from './worktreeSnapshot';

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

describe('what a save holds, and how long it is kept', () => {
  const refs = () => git('for-each-ref', '--format=%(refname)', 'refs/overcli/snapshots/').split('\n').filter(Boolean);

  it('catches an edit of the same size made in the same second git last looked', async () => {
    // The scratch index starts as a copy of the repo's own. Git only trusts
    // an index entry older than the index itself, so the copy has to keep
    // the original's time or this edit reads as "unchanged".
    for (let i = 0; i < 5; i++) {
      write('a.txt', `v${i}a\n`);
      git('commit', '-q', '-am', `v${i}`);
      write('a.txt', `v${i}b\n`);
      const s = await snap();
      expect(git('show', `${s.commit}:a.txt`)).toBe(`v${i}b`);
    }
  });

  it('saves staged, unstaged and untracked changes alike, and leaves the index as it was', async () => {
    write('a.txt', 'staged\n');
    git('add', 'a.txt');
    write('a.txt', 'staged then edited\n');
    write('new.txt', 'untracked\n');
    rmSync(join(repo, 'gone.txt'));
    const before = git('status', '--porcelain');
    const s = await snap();
    expect(git('show', `${s.commit}:a.txt`)).toBe('staged then edited');
    expect(git('show', `${s.commit}:new.txt`)).toBe('untracked');
    expect(git('ls-tree', '-r', '--name-only', s.commit).split('\n').sort()).toEqual(['a.txt', 'new.txt']);
    expect(git('status', '--porcelain')).toBe(before);
  });

  it('saves a repo that has no index file yet', async () => {
    rmSync(join(repo, '.git', 'index'));
    write('a.txt', 'mine\n');
    const s = await snap();
    expect(git('show', `${s.commit}:a.txt`)).toBe('mine');
    expect(git('show', `${s.commit}:gone.txt`)).toBe('tracked');
  });

  it('removes a folder of files the errand made, and the folders left empty', async () => {
    const s = await snap();
    for (let i = 0; i < 150; i++) {
      mkdirSync(join(repo, 'out', `d${i % 7}`, 'deep'), { recursive: true });
      write(join('out', `d${i % 7}`, 'deep', `f${i}.txt`), 'x\n');
    }
    expect(await restoreWorktreeSnapshot(repo, s)).toEqual({ ok: true });
    expect(existsSync(join(repo, 'out'))).toBe(false);
    expect(read('a.txt')).toBe('one\n');
  });

  it('lets saves go once they are two weeks old, and never the one just made', async () => {
    const old = await snap();
    write('a.txt', 'later\n');
    const recent = await snap();
    expect(refs()).toHaveLength(2);
    expect(await pruneSnapshots(repo, Date.now() + SNAPSHOT_KEEP_MS - 60_000)).toBe(0);
    // A save made "two weeks from now" sweeps the old ones and keeps its own.
    write('a.txt', 'latest\n');
    const made = await snapshotWorktree(repo, Date.now() + SNAPSHOT_KEEP_MS + 60_000);
    if (!made.ok) throw new Error(made.error);
    expect(refs()).toEqual([snapshotRef(made.snapshot.commit)]);
    expect(await restoreWorktreeSnapshot(repo, made.snapshot)).toEqual({ ok: true });
    expect([old.commit, recent.commit]).not.toContain(made.snapshot.commit);
  });

  it('drops the saves it is told nothing needs, and only ever a save', async () => {
    const a = await snap();
    write('a.txt', 'later\n');
    const b = await snap();
    const main = git('rev-parse', 'main');
    expect(await dropSnapshots(repo, [a.commit, a.commit, 'HEAD', '../../heads/main', main, '', 'not-a-commit'])).toEqual({ ok: true, dropped: 1 });
    expect(refs()).toEqual([snapshotRef(b.commit)]);
    expect(git('rev-parse', 'main')).toBe(main);
    expect(git('symbolic-ref', 'HEAD')).toBe('refs/heads/main');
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
