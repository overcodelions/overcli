// A workspace run readies (npm ci, a compile) only the repos its work touches,
// when a step first needs them, and one on an open pull request checks out
// only that pull request's repos. Every repo, every run, was most of what a
// busy server did.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { useTestHost } from '../testHost';

useTestHost('/tmp/overcli-runtime-ready-repos-tests');

const steps = vi.hoisted(() => ({ first: ['Read'] as string[] }));
vi.mock('./runsStore', () => ({ loadAllRuns: () => [], saveRun: vi.fn(), deleteRun: vi.fn() }));
vi.mock('./storage', () => ({
  loadAllFlows: () => [
    {
      id: 'f',
      name: 'F',
      input: 'user_prompt',
      participants: [{ id: 'p', name: 'P', backend: 'claude', model: 'claude-sonnet-5', kind: 'primary' }],
      steps: [
        { id: 'plan', participantId: 'p', role: 'planner', inputs: ['user_prompt'], tools: steps.first, output: 'plan.md' },
        { id: 'build', participantId: 'p', role: 'implementer', inputs: ['plan.md'], tools: ['Read', 'Edit'], output: 'code.md' },
      ],
      source: 'user',
      filePath: '/tmp/f.yaml',
    },
  ],
}));
vi.mock('./preflight', () => ({ preflightRun: async () => ({ ok: true, checks: [] }), formatPreflight: () => '' }));

const git = vi.hoisted(() => ({ dirty: [] as string[], create: vi.fn() }));
vi.mock('../workspace', () => ({ ensureCoordinatorSymlinkRoot: () => ({ ok: true, rootPath: '/tmp/root' }), removeCoordinatorSymlinkRoot: () => ({ ok: true }) }));
vi.mock('../git', () => ({
  baseBranchExistsAsync: vi.fn(async () => true),
  createWorktreeAsync: git.create,
  detectBaseBranchAsync: vi.fn(async () => 'main'),
  removeWorktreeAsync: vi.fn(async () => ({ ok: true })),
  runGit: () => ({ stdout: '', stderr: '', exitCode: 0 }),
  runGitAsync: async (args: string[], cwd: string) => ({
    stdout: args[0] === 'remote' ? `https://host.example/acme/${path.basename(cwd)}.git\n` : args[0] === 'status' ? (git.dirty.includes(path.basename(cwd)) ? ' M a.ts\n' : '') : 'abc123\n',
    stderr: '',
    exitCode: 0,
  }),
  worktreeNameTaken: () => false,
}));

import { FlowRuntimeImpl } from './runtime';
import type { AppSettings, Project, Workspace } from '../../shared/types';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'overcli-ready-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const NAMES = ['shop', 'shop-api', 'web', 'docs'];
const PROJECTS = NAMES.map((name) => ({ id: name, name, path: `/repos/${name}` })) as unknown as Project[];
const WORKSPACES = [{ id: 'w', name: 'acme', rootPath: '/ws', projectIds: NAMES }] as unknown as Workspace[];
const flush = () => new Promise((r) => setTimeout(r, 5));

function harness() {
  const readied: string[][] = [];
  const rt = new FlowRuntimeImpl(
    { send: () => ({ ok: true as const }), stop: () => {}, prewarm: () => {}, dropIfPrewarmed: () => {} } as never,
    () => {},
    () => PROJECTS,
    () => ({ backends: {}, agentBranchPrefix: 'agent/' }) as unknown as AppSettings,
    () => WORKSPACES,
  );
  rt.needsReadying = (p) => p !== '/repos/docs';
  rt.afterFork = async (checkouts) => void readied.push(checkouts.map((c) => path.basename(c.projectPath)).sort());
  const start = async (userPrompt: string, more: object = {}) => {
    const res = await rt.startRun({ flowId: 'f', projectPath: '/ws', userPrompt, runIn: 'worktree', workerId: 'w1', allowExternalActions: true, ...more });
    if (!res.ok) throw new Error(res.error);
    await flush();
    return rt.getRun(res.runId)!;
  };
  /// The plan step ends having written `plan`.
  const planned = async (run: { id: string; artifacts: object }, plan: string) => {
    Object.assign(run.artifacts, { 'plan.md': { name: 'plan.md', kind: 'markdown', body: plan, producedByStepId: 'plan', producedAt: 1 } });
    (rt as unknown as { advanceAfterStep(id: string, step: string): void }).advanceAfterStep(run.id, 'plan');
    await flush();
  };
  return { rt, readied, start, planned };
}

beforeEach(() => {
  steps.first = ['Read', 'Bash(git -C web log:*)'];
  git.dirty = [];
  git.create.mockReset();
  git.create.mockImplementation(async ({ projectPath }: { projectPath: string }) => {
    const worktreePath = path.join(tmp, path.basename(projectPath));
    fs.mkdirSync(worktreePath, { recursive: true });
    return { ok: true, worktreePath, branchName: 'agent/x' };
  });
});

describe('readying a workspace run\'s repos', () => {
  it('readies nothing to plan, then what the plan names, before the step that builds', async () => {
    const h = harness();
    const run = await h.start('Fix the total on the basket page');
    expect(git.create).toHaveBeenCalledTimes(4);
    expect(h.readied).toEqual([]);
    await h.planned(run, 'Change web/src/basket.ts. Nothing in docs.');
    expect(h.readied).toEqual([['web']]);
    expect(run.readied).toEqual([path.join(tmp, 'web')]);
  });

  it('adds a repo that was changed though nothing named it, once', async () => {
    const h = harness();
    const run = await h.start('Fix web');
    git.dirty = ['shop-api'];
    await h.planned(run, 'In web.');
    expect(h.readied).toEqual([['shop-api', 'web']]);
    run.state = { kind: 'running', currentStepId: 'plan' };
    await h.planned(run, 'In web.');
    expect(h.readied).toHaveLength(1);
  });

  it('readies every repo with a setup when nothing says which', async () => {
    steps.first = ['Bash'];
    const h = harness();
    await h.start('Make it faster');
    expect(h.readied).toEqual([['shop', 'shop-api', 'web']]);
  });

  it('readies nothing when what is named has no setup', async () => {
    const h = harness();
    await h.planned(await h.start('Fix a typo'), 'Only docs changes.');
    expect(h.readied).toEqual([]);
  });

  it('readies a new checkout made where an earlier run\'s was', async () => {
    const h = harness();
    await h.planned(await h.start('one'), 'web');
    await h.planned(await h.start('two'), 'web');
    expect(h.readied).toEqual([['web'], ['web']]);
  });

  it('does not go on with a run stopped while its repos were being readied', async () => {
    const h = harness();
    let done = () => {};
    h.rt.afterFork = () => new Promise<void>((r) => (done = r));
    const run = await h.start('Fix web');
    await h.planned(run, 'web');
    h.rt.abortRun({ runId: run.id });
    const attempts = run.attempts.length;
    done();
    await flush();
    expect(run.attempts).toHaveLength(attempts);
  });

  it('readies a checkout before its tests run for a push', async () => {
    const h = harness();
    const run = await h.start('Fix it');
    await h.rt.readyCheckout(path.join(tmp, 'shop'));
    await h.rt.readyCheckout(path.join(tmp, 'shop'));
    expect(h.readied).toEqual([['shop']]);
    expect(run.readied).toHaveLength(1);
  });
});

describe('a run on an open pull request', () => {
  it('checks out and readies only its repos, and a resume does not add the rest', async () => {
    const h = harness();
    const run = await h.start('Resolve the conflict', { continues: 'feature/x', mergeRepos: ['acme/shop-api'] });
    expect(git.create).toHaveBeenCalledTimes(1);
    expect(run.workspaceWorktrees?.map((m) => m.name)).toEqual(['shop-api']);
    expect(run.onlyPrRepos).toBe(true);
    expect((h.rt as unknown as { pendingWorkspaceMembers(r: unknown): unknown[] }).pendingWorkspaceMembers(run)).toEqual([]);
    await h.planned(run, 'Take both sides.');
    expect(h.readied).toEqual([['shop-api']]);
  });

  it('checks out every repo when none matches, rather than the wrong ones', async () => {
    const h = harness();
    const run = await h.start('Resolve it', { continues: 'feature/x', mergeRepos: ['acme/renamed'] });
    expect(git.create).toHaveBeenCalledTimes(4);
    expect(run.onlyPrRepos).toBeUndefined();
  });
});
