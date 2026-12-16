import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FlowRun } from '../../shared/flows/schema';
import { BranchLander, describe as describeLanded, type LandDeps } from './landBranches';

// Real git into temp repos, which a slow CI runner can take past the 5s default.
vi.setConfig({ testTimeout: 20_000 });

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const BRANCH = 'agent/acme-12-wording-aaaaaa';
const gitSync = (args: string[], cwd: string) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@acme.example', ...args], { cwd, stdio: 'pipe' }).toString();
const realGit: LandDeps['git'] = async (args, cwd) => {
  try {
    return { ok: true, stdout: gitSync(args, cwd) };
  } catch (err) {
    const e = err as { stderr?: Buffer; stdout?: Buffer };
    return { ok: false, error: `${e.stderr ?? ''}${e.stdout ?? ''}` };
  }
};

/// A repo with `trunk` on origin and a worktree for a run, started from
/// `from` (a remote branch). `git` stands in for the server's.
function setUp(opts: { git?: LandDeps['git'] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'overcli-landing-'));
  dirs.push(root);
  gitSync(['init', '-q', '--bare', '-b', 'trunk', 'app.git'], root);
  gitSync(['clone', '-q', 'app.git', 'app'], root);
  const app = path.join(root, 'app');
  fs.writeFileSync(path.join(app, 'README.md'), '# app\nHello.\n');
  gitSync(['checkout', '-q', '-b', 'trunk'], app);
  gitSync(['add', '-A'], app);
  gitSync(['commit', '-qm', 'init'], app);
  gitSync(['push', '-q', 'origin', 'trunk'], app);
  const notes: string[] = [];
  const lander = new BranchLander({
    git: opts.git ?? realGit,
    repos: () => [
      {
        name: 'app',
        url: 'git@bitbucket.org:acme/app.git',
        path: app,
        defaultBranch: 'trunk',
        addedBy: 'Bo',
        at: 0,
      },
    ],
    attach: (_runId, _name, body) => void notes.push(body),
    log: () => {},
  });
  const worktree = (from: string) => {
    const wt = path.join(root, 'wt');
    gitSync(['worktree', 'add', '-q', '-b', 'agent/z', wt, from], app);
    return wt;
  };
  const runAt = (wt: string, extra: Partial<FlowRun> = {}) =>
    ({
      id: '333444555',
      flowId: 'org-pr-app',
      projectPath: wt,
      sourceProjectPath: app,
      worktreePath: wt,
      userPrompt: 'Do the tickets',
      artifacts: {},
      baselineCommit: gitSync(['rev-parse', 'HEAD'], wt).trim(),
      createdAt: Date.now() - 2000,
      ...extra,
    }) as unknown as FlowRun;
  const remote = (ref: string) => gitSync(['rev-parse', ref], path.join(root, 'app.git')).trim();
  return { root, app, lander, notes, worktree, runAt, remote };
}

describe('a merge the run resolved back to the branch as it was', () => {
  it('commits and pushes the merge, though no file differs from the branch', async () => {
    const { root, app, lander, worktree, runAt, remote } = setUp();
    // The pull request's branch and the default branch change the same line.
    gitSync(['checkout', '-q', '-b', 'feature', 'trunk'], app);
    fs.writeFileSync(path.join(app, 'README.md'), '# app\nHello, branch.\n');
    gitSync(['commit', '-qam', 'Branch wording'], app);
    gitSync(['push', '-q', 'origin', `HEAD:refs/heads/${BRANCH}`], app);
    gitSync(['checkout', '-q', 'trunk'], app);
    fs.writeFileSync(path.join(app, 'README.md'), '# app\nHello, trunk.\n');
    gitSync(['commit', '-qam', 'Trunk wording'], app);
    gitSync(['push', '-q', 'origin', 'trunk'], app);
    gitSync(['fetch', '-q', 'origin'], app);
    const wt = worktree(`origin/${BRANCH}`);
    const run = runAt(wt, { continues: BRANCH });
    // The server starts the merge (mergeOnConflict.ts); the run keeps the branch's side.
    expect(() => gitSync(['merge', '--no-commit', '--no-ff', 'origin/trunk'], wt)).toThrow();
    gitSync(['checkout', '--ours', 'README.md'], wt);
    gitSync(['add', 'README.md'], wt);
    expect(gitSync(['status', '--porcelain'], wt).trim()).toBe('');

    const landed = await lander.land(run);

    expect(landed).toEqual([{ repo: 'app', branch: BRANCH, updated: true }]);
    const parents = gitSync(['rev-list', '--parents', '-n', '1', BRANCH], path.join(root, 'app.git')).trim().split(' ');
    expect(parents).toHaveLength(3);
    expect(parents).toContain(remote('trunk'));
  });
});

describe('commits a run left on a branch it does not push', () => {
  it('pushes HEAD and names the other branch as not pushed', async () => {
    const { lander, notes, worktree, runAt } = setUp();
    const wt = worktree('origin/trunk');
    const run = runAt(wt);
    gitSync(['checkout', '-q', '-b', 'ACME-1'], wt);
    fs.writeFileSync(path.join(wt, 'one.txt'), 'one\n');
    gitSync(['add', '-A'], wt);
    gitSync(['commit', '-qm', 'ACME-1'], wt);
    gitSync(['checkout', '-q', '-b', 'ACME-2', 'origin/trunk'], wt);
    fs.writeFileSync(path.join(wt, 'two.txt'), 'two\n');
    gitSync(['add', '-A'], wt);
    gitSync(['commit', '-qm', 'ACME-2'], wt);

    const [l] = await lander.land(run);

    expect(l.branch).toBeTruthy();
    expect(l.error).toBeUndefined();
    expect(l.stranded).toEqual(['ACME-1']);
    expect(notes[0]).toMatch(/app: not pushed — this run also committed on ACME-1, and a run pushes only one branch/);
  });

  it('says so even when the branch it ended on has nothing to push', async () => {
    const { lander, notes, worktree, runAt } = setUp();
    const wt = worktree('origin/trunk');
    const run = runAt(wt);
    gitSync(['checkout', '-q', '-b', 'ACME-1'], wt);
    fs.writeFileSync(path.join(wt, 'one.txt'), 'one\n');
    gitSync(['add', '-A'], wt);
    gitSync(['commit', '-qm', 'ACME-1'], wt);
    gitSync(['checkout', '-q', 'agent/z'], wt);

    const [l] = await lander.land(run);

    expect(l).toMatchObject({ skipped: 'no changes', stranded: ['ACME-1'] });
    expect(notes[0]).not.toMatch(/^Nothing to push/);
    expect(notes[0]).toMatch(/not pushed — this run also committed on ACME-1/);
  });

  it('does not count a commit the run amended away', async () => {
    const { lander, worktree, runAt } = setUp();
    const wt = worktree('origin/trunk');
    const run = runAt(wt);
    fs.writeFileSync(path.join(wt, 'one.txt'), 'one\n');
    gitSync(['add', '-A'], wt);
    gitSync(['commit', '-qm', 'First try'], wt);
    gitSync(['commit', '-q', '--amend', '-m', 'Second try'], wt);

    const [l] = await lander.land(run);

    expect(l.stranded).toBeUndefined();
    expect(l.branch).toBeTruthy();
  });
});

describe('a push the host does not show', () => {
  it('is an error, not a pushed branch', async () => {
    const { lander, worktree, runAt } = setUp({
      git: async (args, cwd) => (args[0] === 'ls-remote' ? { ok: true, stdout: `${'f'.repeat(40)}\trefs/heads/x\n` } : realGit(args, cwd)),
    });
    const wt = worktree('origin/trunk');
    const run = runAt(wt);
    fs.writeFileSync(path.join(wt, 'one.txt'), 'one\n');

    const [l] = await lander.land(run);

    expect(l.branch).toBeUndefined();
    expect(l.error).toMatch(/the push said it went through, but .+ on the host is at ffffffffffff/);
  });
});

describe('the check after a push', () => {
  it('asks where the push went, not a fetch mirror that may lag', async () => {
    const asked: string[] = [];
    const { lander, root, worktree, runAt } = setUp({
      git: async (args, cwd) => {
        if (args[0] === 'ls-remote') asked.push(args[1]);
        return realGit(args, cwd);
      },
    });
    const wt = worktree('origin/trunk');
    // Fetches from a copy of the repo; pushes to the real one.
    gitSync(['clone', '-q', '--bare', 'app.git', 'mirror.git'], root);
    gitSync(['remote', 'set-url', 'origin', path.join(root, 'mirror.git')], wt);
    gitSync(['remote', 'set-url', '--push', 'origin', path.join(root, 'app.git')], wt);
    const run = runAt(wt);
    fs.writeFileSync(path.join(wt, 'one.txt'), 'one\n');

    const [l] = await lander.land(run);

    expect(l.error).toBeUndefined();
    expect(l.branch).toBeTruthy();
    expect(asked).toEqual([path.join(root, 'app.git')]);
  });
});

describe('the check after adding to a branch it continues', () => {
  it('is an error when the host shows the branch somewhere else, and says when it is not there at all', async () => {
    for (const [answer, says] of [
      [`${'e'.repeat(40)}\trefs/heads/agent/acme-12\n`, /on the host is at eeeeeeeeeeee/],
      ['', /on the host is not there/],
    ] as const) {
      const { lander, app, worktree, runAt } = setUp({
        git: async (args, cwd) => (args[0] === 'ls-remote' ? { ok: true, stdout: answer } : realGit(args, cwd)),
      });
      gitSync(['push', '-q', 'origin', 'trunk:refs/heads/agent/acme-12'], app);
      gitSync(['fetch', '-q', 'origin'], app);
      const wt = worktree('origin/agent/acme-12');
      const run = runAt(wt, { continues: 'agent/acme-12' });
      fs.writeFileSync(path.join(wt, 'one.txt'), 'one\n');

      const [l] = await lander.land(run);

      expect(l.updated).toBeUndefined();
      expect(l.error).toMatch(says);
    }
  });
});

describe('describe', () => {
  it('keeps repos with nothing to push quiet, unless they stranded commits', () => {
    const text = describeLanded([
      { repo: 'a', skipped: 'no changes' },
      { repo: 'b', skipped: 'no changes', stranded: ['ACME-3'] },
    ]);
    expect(text).toContain('b: not pushed — this run also committed on ACME-3');
    expect(text).toContain('1 other repo had no changes.');
  });
});

describe('a branch deleted on the host while its run worked', () => {
  it('is not brought back', async () => {
    const { root, app, lander, worktree, runAt } = setUp();
    gitSync(['checkout', '-q', '-b', BRANCH, 'trunk'], app);
    fs.writeFileSync(path.join(app, 'a.txt'), 'a\n');
    gitSync(['add', '-A'], app);
    gitSync(['commit', '-qm', 'a'], app);
    gitSync(['push', '-q', 'origin', BRANCH], app);
    const wt = worktree(`origin/${BRANCH}`);
    const run = runAt(wt, { continues: BRANCH });
    gitSync(['branch', '-D', BRANCH], path.join(root, 'app.git'));
    fs.writeFileSync(path.join(wt, 'fix.txt'), 'fix\n');
    const landed = await lander.land(run);
    expect(landed[0].skipped).toContain('was deleted while this run worked');
    expect(gitSync(['branch', '--format=%(refname:short)'], path.join(root, 'app.git')).trim()).toBe('trunk');
  });
});
