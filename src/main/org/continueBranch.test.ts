import { describe, expect, it, vi } from 'vitest';
import type { FlowRun } from '../../shared/flows/schema';
import type { CiWatch } from './ciWatch';
import { branchOpen, continueBranchFor, isSharedLine, type ContinueBranchDeps } from './continueBranch';
import { LANDED_ARTIFACT } from './landBranches';
import type { ConnectedRepo } from './repos';

const WS = '/data/workspaces/ws-acme';
const repo = (name: string): ConnectedRepo => ({ name, path: `/data/repos/${name}`, defaultBranch: 'main' }) as ConnectedRepo;
const API = repo('acme-api');
const WEB = repo('acme-web');

/// A workspace run that landed `body`, in a coordinator folder of its own.
function wsRun(over: Partial<FlowRun> & { landed?: string }): FlowRun {
  const { landed, ...rest } = over;
  return {
    id: 'run-1',
    workerId: 'w1',
    projectPath: '/data/coordinators/run-1',
    sourceProjectPath: WS,
    workspaceWorktrees: [{ name: 'acme-api', projectPath: API.path, worktreePath: '/wt/acme-api', branchName: 'feature/ACME-123' }],
    orchestrationItemTitle: 'ACME-123: Keep audit records per thread',
    userPrompt: 'Fix ACME-123',
    createdAt: 1,
    artifacts: landed ? { [LANDED_ARTIFACT]: { name: LANDED_ARTIFACT, kind: 'markdown', body: landed, producedByStepId: 'land', producedAt: 2 } } : {},
    ...rest,
  } as unknown as FlowRun;
}

function deps(over: Partial<ContinueBranchDeps> & { openBranches?: Record<string, string[]> } = {}): ContinueBranchDeps {
  const { openBranches = {}, ...rest } = over;
  return {
    repos: () => [API, WEB],
    workspaces: () => [{ rootPath: WS, repos: ['acme-api', 'acme-web'] }],
    runs: () => [],
    ciWatches: () => [],
    fixAskedOn: () => false,
    open: async (r, b) => (openBranches[r.name] ?? []).includes(b),
    ...rest,
  };
}

const LANDED = '- Opened a pull request for acme-api: https://git.acme.test/acme-api/pull-requests/7 (branch feature/ACME-123-keep-audit-records-ab12cd)\n- 1 other repo had no changes.';
const ask = (title: string, prompt = 'Fix the build') => ({ projectPath: WS, workerId: 'w1', title, prompt });

describe('continueBranchFor on the team’s open pull requests', () => {
  const marker = (b: string) => ask('PR #42: address the review', `Fix the review comments.\n[continue-branch: ${b}]`);

  it('continues a teammate’s branch with an open pull request, for a worker allowed to', async () => {
    const d = deps({ openBranches: { 'acme-web': ['feature/ACME-9-sort'] }, mayContinueOpenPrs: () => true, hasOpenPr: async (r, b) => r.name === 'acme-web' && b === 'feature/ACME-9-sort' });
    expect(await continueBranchFor(marker('feature/ACME-9-sort'), d)).toBe('feature/ACME-9-sort');
  });

  it('continues a branch the server\u2019s record says its runs pushed, once the runs are pruned', async () => {
    const d = deps({ openBranches: { 'acme-web': ['agent/ACME-9-sort'] }, pushedByWorker: (id, r, b) => id === 'w1' && r.name === 'acme-web' && b === 'agent/ACME-9-sort' });
    expect(await continueBranchFor(marker('agent/ACME-9-sort'), d)).toBe('agent/ACME-9-sort');
    expect(await continueBranchFor({ ...marker('agent/ACME-9-sort'), workerId: 'w2' }, d)).toEqual({ refused: expect.any(String) });
  });

  it('refuses it for a worker that only adds to its own', async () => {
    const d = deps({ openBranches: { 'acme-web': ['feature/ACME-9-sort'] }, mayContinueOpenPrs: () => false, hasOpenPr: async () => true });
    expect(await continueBranchFor(marker('feature/ACME-9-sort'), d)).toEqual({ refused: expect.any(String) });
  });

  it('refuses a branch with no open pull request, even one still on origin', async () => {
    const d = deps({ openBranches: { 'acme-web': ['release/2026-11'] }, mayContinueOpenPrs: () => true, hasOpenPr: async () => false });
    expect(await continueBranchFor(marker('release/2026-11'), d)).toEqual({ refused: expect.any(String) });
  });

  it('never pushes onto a shared line, even one with a pull request open', async () => {
    for (const b of ['develop', 'main', 'master', 'release/2026-11', 'hotfix/1.2.1', 'support/1.x']) {
      const d = deps({ openBranches: { 'acme-web': [b] }, mayContinueOpenPrs: () => true, hasOpenPr: async () => true });
      expect(await continueBranchFor(marker(b), d), b).toEqual({ refused: expect.any(String) });
    }
    // Not even one this worker's runs pushed there itself.
    const own = deps({ openBranches: { 'acme-web': ['develop'] }, fixAskedOn: () => true });
    expect(await continueBranchFor(marker('develop'), own)).toEqual({ refused: expect.any(String) });
  });

  it('refuses release lines named with a dash, dot or underscore, but not a feature that starts with the word', async () => {
    for (const b of ['release-1.4', 'release_2026.11', 'hotfix-1.2.1', 'support.3', 'release-v2', 'next']) {
      const d = deps({ openBranches: { 'acme-web': [b] }, mayContinueOpenPrs: () => true, hasOpenPr: async () => true });
      expect(await continueBranchFor(marker(b), d), b).toEqual({ refused: expect.any(String) });
    }
    const feature = deps({ openBranches: { 'acme-web': ['release-notes-tidy'] }, mayContinueOpenPrs: () => true, hasOpenPr: async () => true });
    expect(await continueBranchFor(marker('release-notes-tidy'), feature)).toBe('release-notes-tidy');
  });

  it('continues a stacked pull request’s base branch, which has one of its own', async () => {
    // feature-a has its own pull request, and feature-b's merges into it.
    const d = deps({ openBranches: { 'acme-web': ['feature/ACME-9-a'] }, mayContinueOpenPrs: () => true, hasOpenPr: async () => true });
    expect(await continueBranchFor(marker('feature/ACME-9-a'), d)).toBe('feature/ACME-9-a');
  });

  it('refuses an org’s own shared lines from OVERCLI_PROTECTED_BRANCHES', async () => {
    const env = { OVERCLI_PROTECTED_BRANCHES: 'stable, env-*, rc/*' };
    for (const b of ['stable', 'env-eu', 'rc/7']) expect(isSharedLine({ defaultBranch: 'main' }, b, env), b).toBe(true);
    for (const b of ['stable-fix', 'feature/env-eu']) expect(isSharedLine({ defaultBranch: 'main' }, b, env), b).toBe(false);
    // A pattern's dots and brackets are literal.
    expect(isSharedLine({ defaultBranch: 'main' }, 'v1x0', { OVERCLI_PROTECTED_BRANCHES: 'v1.0' })).toBe(false);
    vi.stubEnv('OVERCLI_PROTECTED_BRANCHES', 'stable');
    try {
      const d = deps({ openBranches: { 'acme-web': ['stable'] }, mayContinueOpenPrs: () => true, hasOpenPr: async () => true });
      expect(await continueBranchFor(marker('stable'), d)).toEqual({ refused: expect.any(String) });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('continueBranchFor in a workspace', () => {
  it('continues the open branch an earlier run landed for the same ticket', async () => {
    const d = deps({ runs: () => [wsRun({ landed: LANDED })], openBranches: { 'acme-api': ['feature/ACME-123-keep-audit-records-ab12cd'] } });
    expect(await continueBranchFor(ask('ACME-123: Fix the test mocks so the build compiles'), d)).toBe('feature/ACME-123-keep-audit-records-ab12cd');
  });

  it('starts fresh once that branch is merged or gone', async () => {
    const d = deps({ runs: () => [wsRun({ landed: LANDED })], openBranches: {} });
    expect(await continueBranchFor(ask('ACME-123: Fix the test mocks'), d)).toBeNull();
  });

  it("doesn't follow a ticket the prompt only mentions", async () => {
    const d = deps({ runs: () => [wsRun({ landed: LANDED })], openBranches: { 'acme-api': ['feature/ACME-123-keep-audit-records-ab12cd'] } });
    expect(await continueBranchFor(ask('Fix the flaky build', 'Like ACME-123, fix the mocks'), d)).toBeNull();
  });

  it("doesn't build on another worker's branch, or another ticket's", async () => {
    const d = deps({
      runs: () => [wsRun({ landed: LANDED, workerId: 'w2' }), wsRun({ landed: LANDED, orchestrationItemTitle: 'ACME-999: Something else', userPrompt: 'ACME-999' })],
      openBranches: { 'acme-api': ['feature/ACME-123-keep-audit-records-ab12cd'] },
    });
    expect(await continueBranchFor(ask('ACME-123: Fix the test mocks'), d)).toBeNull();
  });

  it('takes the newest landed branch that is still open', async () => {
    const older = wsRun({ id: 'old', createdAt: 1, landed: '- Opened a pull request for acme-api: https://x/1 (branch feature/ACME-123-first)' });
    const newer = wsRun({ id: 'new', createdAt: 5, landed: '- Opened a pull request for acme-api: https://x/2 (branch feature/ACME-123-second)' });
    const d = deps({ runs: () => [older, newer], openBranches: { 'acme-api': ['feature/ACME-123-first', 'feature/ACME-123-second'] } });
    expect(await continueBranchFor(ask('ACME-123: Again'), d)).toBe('feature/ACME-123-second');
  });

  it("falls back to the CI watcher's record once the earlier run is pruned", async () => {
    const watch = { workerId: 'w1', repo: 'acme-api', branch: 'feature/ACME-123-keep-audit-records-ab12cd', title: 'ACME-123: Keep audit records per thread', startedAt: 3 } as CiWatch;
    const d = deps({ ciWatches: () => [watch], openBranches: { 'acme-api': [watch.branch] } });
    expect(await continueBranchFor(ask('ACME-123: Fix the test mocks'), d)).toBe(watch.branch);
  });

  it("ignores the watcher's record for a repo outside this workspace", async () => {
    const watch = { workerId: 'w1', repo: 'acme-other', branch: 'feature/ACME-123-x', title: 'ACME-123: X', startedAt: 3 } as CiWatch;
    const d = deps({ ciWatches: () => [watch], openBranches: { 'acme-api': [watch.branch] } });
    expect(await continueBranchFor(ask('ACME-123: Fix'), d)).toBeNull();
  });

  it('a reply to the CI DM, planned under the ticket, continues the red branch', async () => {
    // The reply starts a run titled for the ticket, with no marker: the
    // watcher's record of the red branch is what finds it.
    const red = { workerId: 'w1', repo: 'acme-api', branch: 'feature/ACME-123-keep-audit-records-ab12cd', title: 'ACME-123: Keep audit records per thread', startedAt: 3, status: 'gave-up', followedUp: true } as CiWatch;
    const d = deps({ ciWatches: () => [red], runs: () => [wsRun({ landed: LANDED })], openBranches: { 'acme-api': [red.branch] } });
    expect(await continueBranchFor(ask('ACME-123: Fix Session type mismatch so the build compiles', 'Continue that pull request; do not open a new one.'), d)).toBe(red.branch);
  });

  it('a CI fix with the marker continues its branch only when the watcher asked for it', async () => {
    const prompt = 'Fix CI [continue-branch: feature/ACME-5-x]';
    const open = { 'acme-web': ['feature/ACME-5-x'] };
    expect(await continueBranchFor(ask('Fix CI', prompt), deps({ openBranches: open }))).toEqual({ refused: expect.any(String) });
    expect(await continueBranchFor(ask('Fix CI', prompt), deps({ openBranches: open, fixAskedOn: () => true }))).toBe('feature/ACME-5-x');
  });

  // Two pull requests for one ticket: the one the worker opened for it, and
  // a later fix that landed beside it rather than on it.
  const first = wsRun({ id: 'first', createdAt: 1, landed: '- Opened a pull request for acme-api: https://git.acme.test/acme-api/pull-requests/439 (branch feature/ACME-123-first)' });
  const stray = wsRun({ id: 'stray', createdAt: 5, landed: '- Opened a pull request for acme-api: https://git.acme.test/acme-api/pull-requests/440 (branch feature/ACME-123-stray)' });
  const both = { 'acme-api': ['feature/ACME-123-first', 'feature/ACME-123-stray'] };

  it('takes the pull request the ask names over the newest one', async () => {
    const d = deps({ runs: () => [first, stray], openBranches: both });
    expect(await continueBranchFor(ask('ACME-123: Add the cast fix to the existing PR 439 branch'), d)).toBe('feature/ACME-123-first');
    expect(await continueBranchFor(ask('ACME-123: Add the cast fix', 'Put it on #439, not the other one.'), d)).toBe('feature/ACME-123-first');
    expect(await continueBranchFor(ask('ACME-123: Add the cast fix', 'Something about 439 lines'), d)).toBe('feature/ACME-123-stray');
  });

  it('a marker for a branch this worker pushed here counts, whatever the title', async () => {
    const d = deps({ runs: () => [first, stray], openBranches: both });
    expect(await continueBranchFor(ask('Add the cast fix', 'Fix it [continue-branch: feature/ACME-123-first]'), d)).toBe('feature/ACME-123-first');
  });

  it("a marker for a branch this worker didn't push is refused", async () => {
    const theirs = wsRun({ workerId: 'w2', landed: '- Opened a pull request for acme-api: https://x/9 (branch feature/ACME-9-theirs)' });
    const d = deps({ runs: () => [theirs], openBranches: { 'acme-api': ['feature/ACME-9-theirs'] } });
    expect(await continueBranchFor(ask('Add the cast fix', '[continue-branch: feature/ACME-9-theirs]'), d)).toEqual({ refused: expect.any(String) });
  });
});

describe('continueBranchFor in a repo', () => {
  it('continues the open branch an earlier repo run landed for the same ticket', async () => {
    const run = { ...wsRun({ landed: LANDED }), projectPath: API.path, sourceProjectPath: undefined, workspaceWorktrees: undefined } as unknown as FlowRun;
    const d = deps({ runs: () => [run], openBranches: { 'acme-api': ['feature/ACME-123-keep-audit-records-ab12cd'] } });
    expect(await continueBranchFor({ projectPath: API.path, workerId: 'w1', title: 'ACME-123: Follow up', prompt: '' }, d)).toBe('feature/ACME-123-keep-audit-records-ab12cd');
  });

  it('finds the branch while the run still sits in its worktree', async () => {
    // Until the worktree is swept, the run's projectPath is the worktree, not the repo.
    const run = { ...wsRun({ landed: LANDED }), projectPath: '/home/.overcli/worktrees/acme-api/ACME-123', sourceProjectPath: API.path, workspaceWorktrees: undefined } as unknown as FlowRun;
    const d = deps({ runs: () => [run], openBranches: { 'acme-api': ['feature/ACME-123-keep-audit-records-ab12cd'] } });
    expect(await continueBranchFor({ projectPath: API.path, workerId: 'w1', title: 'ACME-123: Follow up', prompt: '' }, d)).toBe('feature/ACME-123-keep-audit-records-ab12cd');
  });

  it("doesn't take a workspace run's branch for a repo run", async () => {
    const d = deps({ runs: () => [wsRun({ landed: LANDED, sourceProjectPath: API.path })], openBranches: { 'acme-api': ['feature/ACME-123-keep-audit-records-ab12cd'] } });
    expect(await continueBranchFor({ projectPath: API.path, workerId: 'w1', title: 'ACME-123: Follow up', prompt: '' }, d)).toBeNull();
  });
});

describe('a marker whose branch can\u2019t be used', () => {
  const older = wsRun({ id: 'older', createdAt: 5, landed: '- Opened a pull request for acme-api: https://git.acme.test/acme-api/pull-requests/10 (branch feature/ACME-123-old)' });
  const open = { 'acme-api': ['feature/ACME-123-old', 'feature/ACME-123-right'] };
  const refused = (why: string) => ({ refused: expect.stringContaining(why) });

  it('never falls back to the ticket\u2019s older branch when the marker can\u2019t be used', async () => {
    const d = deps({ runs: () => [older], openBranches: open });
    expect(await continueBranchFor(ask('ACME-123: Fix', '[continue-branch: feature/ACME-123-right]'), d)).toEqual(refused('no record of this worker pushing feature/ACME-123-right'));
  });

  it('refuses its own branch once it is merged, gone or unreadable', async () => {
    const d = deps({ runs: () => [older], openBranches: {} });
    expect(await continueBranchFor(ask('ACME-123: Fix', '[continue-branch: feature/ACME-123-old]'), d)).toEqual(refused('merged or gone'));
  });
});

describe('whether a branch is still open', () => {
  const REPO = { path: '/r', defaultBranch: 'main' };
  const git = (fetchError?: string) => {
    const ran: string[][] = [];
    const run = async (args: string[]): Promise<{ ok: true; stdout: string } | { ok: false; error: string }> => {
      ran.push(args);
      if (args[0] === 'fetch' && fetchError) return { ok: false, error: fetchError };
      return args[0] === 'merge-base' ? { ok: false, error: '' } : { ok: true, stdout: 'abc' };
    };
    return { ran, run };
  };

  it('goes by origin, not the copy a deleted branch leaves behind', async () => {
    const g = git("fatal: couldn't find remote ref refs/heads/feature/x");
    expect(await branchOpen(g.run, REPO, 'feature/x')).toBe(false);
    expect(g.ran).toContainEqual(['update-ref', '-d', 'refs/remotes/origin/feature/x']);
    expect(await branchOpen(git().run, REPO, 'feature/x')).toBe(true);
  });

  it('is an error, not a no, when origin can\u2019t be reached', async () => {
    await expect(branchOpen(git('fatal: unable to access: timed out').run, REPO, 'feature/x')).rejects.toThrow("couldn't be fetched");
  });

  it('one repo that can\u2019t be reached doesn\u2019t matter when another has the branch', async () => {
    const over = { pushedByWorker: () => true };
    const prompt = '[continue-branch: feature/ACME-1-x]';
    const down = async (): Promise<boolean> => { throw new Error('down'); };
    expect(await continueBranchFor(ask('ACME-1: Fix', prompt), deps({ ...over, open: async (r) => (r.name === 'acme-api' ? true : down()) }))).toBe('feature/ACME-1-x');
    await expect(continueBranchFor(ask('ACME-1: Fix', prompt), deps({ ...over, open: down }))).rejects.toThrow('down');
  });

  it('refuses two markers rather than taking the first', async () => {
    expect(await continueBranchFor(ask('ACME-1: Fix', '[continue-branch: feature/a] [continue-branch: feature/b]'), deps({ pushedByWorker: () => true, open: async () => true }))).toEqual({ refused: expect.stringContaining('feature/a, feature/b') });
  });
});
