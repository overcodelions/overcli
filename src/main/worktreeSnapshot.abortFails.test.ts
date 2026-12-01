// A merge that conflicts is backed out with `git merge --abort`. When that
// fails too the worktree is left mid-merge, and the person has to be told
// exactly that, with the command that gets them out. Real git everywhere
// here except the abort itself, which is made to fail.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const abort = vi.hoisted(() => ({ fails: false, tried: 0 }));

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const realAsync = promisify(real.execFile) as (file: string, args: string[], opts: object) => Promise<{ stdout: string; stderr: string }>;
  const execFile = ((...args: unknown[]) => (real.execFile as (...a: unknown[]) => unknown)(...args)) as unknown as Record<symbol, unknown>;
  execFile[promisify.custom] = (file: string, args: string[], opts: object) => {
    if (abort.fails && args.includes('--abort')) {
      abort.tried++;
      return Promise.reject(Object.assign(new Error('git merge --abort failed'), { stdout: '', stderr: 'fatal: could not reset the index' }));
    }
    return realAsync(file, args, opts);
  };
  return { ...real, execFile };
});

import { mergeBranchInto } from './worktreeSnapshot';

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
  abort.fails = false;
  abort.tried = 0;
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'overcli-abort-test-')));
  git('init', '-q', '-b', 'main');
  write('a.txt', 'one\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'start');
  // A worker's branch and main both change the same line.
  git('checkout', '-q', '-b', 'worker/x');
  write('a.txt', 'worker\n');
  git('commit', '-q', '-am', 'worker');
  git('checkout', '-q', 'main');
  write('a.txt', 'main\n');
  git('commit', '-q', '-am', 'main');
});

afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe('mergeBranchInto, when backing a conflict out fails', () => {
  it('says the worktree is mid-merge and how to get out, instead of "nothing changed"', async () => {
    abort.fails = true;
    const res = await mergeBranchInto(repo, 'worker/x', 'main');
    expect(abort.tried).toBe(1);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain('mid-merge');
    expect(res.error).toContain('git merge --abort');
    expect(res.error).not.toContain('nothing changed');
    // And it is: the conflict is still in the file, for the person to back out.
    expect(existsSync(join(repo, '.git', 'MERGE_HEAD'))).toBe(true);
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toContain('<<<<<<<');
    git('merge', '--abort');
  });

  it('backs out as usual when the abort works', async () => {
    const res = await mergeBranchInto(repo, 'worker/x', 'main');
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining('nothing changed') });
    expect(existsSync(join(repo, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('main\n');
  });
});
